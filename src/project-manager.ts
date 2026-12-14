import {
  Analysis,
  BuildConfig,
  buildConfigDescription,
  ClassStateNode,
  get_jungle,
  getProjectAnalysis,
  isApplicationManifest,
  JungleBuildDependencies,
  JungleError,
  JungleResourceMap,
  LookupDefinition,
  manifestProducts,
  PreAnalysis,
  ProgramState,
  ProgramStateAnalysis,
  ResolvedJungle,
  StateNode,
  StateNodeDecl,
  TypeMap,
} from "@markw65/monkeyc-optimizer";
import {
  createDocumentationMap,
  generateClassListFromMask,
  hasProperty,
  isStateNode,
  lookupWithType,
  makeToyboxLink,
  visitorNode,
  visitReferences,
} from "@markw65/monkeyc-optimizer/api.js";
import {
  getDeviceInfo,
  getFunctionDocumentation,
  xmlUtil,
} from "@markw65/monkeyc-optimizer/sdk-util.js";
import { mctree } from "@markw65/prettier-plugin-monkeyc";
import { existsSync } from "fs";
import { HTMLElement, NodeType, parse } from "node-html-parser";
import { readFile } from "node:fs/promises";
import * as path from "path";
import * as vscode from "vscode";
import { extensionVersion } from "./extension";

type UpdateElem = { file: string; content: string | null | false };

export function normalize(filepath: string) {
  return filepath.replace(/[\\]/g, "/");
}

export class Project implements vscode.Disposable {
  private currentAnalysis: Analysis | PreAnalysis | null = null;
  public lastGoodAnalysis: Analysis | null = null;
  private junglePromise: Promise<void> = Promise.resolve();
  public resources: JungleResourceMap | null | undefined;
  public buildRuleDependencies: JungleBuildDependencies = {};
  private jungleResult: ResolvedJungle | null = null;
  private currentTimer: NodeJS.Timeout | null = null;
  private currentUpdates: Record<string, string | null | false> | null = null;
  private firstUpdateInBatch = 0;
  private disposables: vscode.Disposable[] = [];
  private extraWatchers: vscode.Disposable[] = [];
  private diagnosticCollection =
    vscode.languages.createDiagnosticCollection("analysis");
  private lastDevice: string | null = null;
  private functionDocumentation: Promise<Map<string, string> | null> | null =
    null;
  private documentXml: Map<string, Promise<HTMLElement>> | null = null;
  private disableAnalysis = false;
  private jungleEditsInProgress = new Map<string, string | false>();

  static create(workspaceFolder: vscode.WorkspaceFolder) {
    const options = getOptimizerBaseConfig(workspaceFolder);
    if (!options.jungleFiles || options.jungleFiles === "") {
      options.jungleFiles = "monkey.jungle";
    }
    const hasAny = options.jungleFiles
      .split(";")
      .some((jungleFile) =>
        existsSync(path.resolve(workspaceFolder.uri.fsPath, jungleFile))
      );

    if (!hasAny) return null;
    return new Project(workspaceFolder, options);
  }

  public getDeviceToBuild(): Promise<string | null> {
    if (!this.jungleResult) {
      return this.getAnalysis().then(() => {
        if (this.jungleResult) return this.getDeviceToBuild();
        return null;
      });
    }
    const { xml } = this.jungleResult;

    const availableDevices: string[] = manifestProducts(xml);
    if (availableDevices.length === 0) {
      vscode.window.showErrorMessage(
        `No devices available to build for ${this.workspaceFolder.name}. Download devices using the SDK Manager.`
      );
      return Promise.resolve(null);
    }

    if (availableDevices.length === 1) {
      return Promise.resolve(availableDevices[0]);
    }

    return getDeviceInfo(this.options)
      .then((deviceInfo) => {
        const quickPickItems: { label: string; description: string }[] = [];
        availableDevices.forEach((device) => {
          if (!deviceInfo[device]) return;
          const item = {
            label: deviceInfo[device].displayName,
            description: device,
          };
          if (device === this.lastDevice) {
            quickPickItems.unshift(item);
          } else {
            quickPickItems.push(item);
          }
        });
        return vscode.window.showQuickPick(quickPickItems, {
          matchOnDescription: true,
        });
      })
      .then((item) => (item ? (this.lastDevice = item.description) : null));
  }

  private constructor(
    private workspaceFolder: vscode.WorkspaceFolder,
    private options: BuildConfig
  ) {
    const disableAnalysis = () =>
      vscode.workspace
        .getConfiguration("prettierMonkeyC", this.workspaceFolder)
        .get("disableAnalysis")
        ? true
        : false;

    this.disableAnalysis = disableAnalysis();

    this.disposables.push(
      this.diagnosticCollection,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration("monkeyC", this.workspaceFolder) ||
          e.affectsConfiguration("prettierMonkeyC", this.workspaceFolder)
        ) {
          const old = JSON.stringify(this.options);
          this.options = getOptimizerBaseConfig(this.workspaceFolder);
          if (
            disableAnalysis() !== this.disableAnalysis ||
            JSON.stringify(this.options) !== old
          ) {
            this.disableAnalysis = disableAnalysis();
            this.reloadJungles(this.currentAnalysis, this.resources);
          }
        }
      })
    );

    this.reloadJungles(null, null);
    this.getFunctionDocumentation();
  }

  clearExtraWatchers() {
    this.extraWatchers.forEach((item) => item.dispose());
    this.extraWatchers.length = 0;
  }

  dispose() {
    this.disposables.forEach((item) => item.dispose());
    this.clearExtraWatchers();
  }

  onSdkChange() {
    this.reloadJungles(this.currentAnalysis, this.resources);
    this.functionDocumentation = null;
    this.documentXml = null;
    this.getFunctionDocumentation();
  }

  diagnosticFromError(e: Error, filepath: string) {
    const error = e as Error & {
      location?: mctree.Node["loc"];
      source?: string;
    };
    let range;
    if (error.location) {
      range = new vscode.Range(
        error.location.start.line - 1,
        error.location.start.column - 1,
        error.location.end.line - 1,
        error.location.end.column - 1
      );
      if (error.location.source) {
        filepath = error.location.source;
      }
    } else {
      range = new vscode.Range(0, 0, 0, 0);
      if (error.source) {
        filepath = error.source;
      }
    }
    const diagnostic = new vscode.Diagnostic(
      range,
      error.message,
      vscode.DiagnosticSeverity.Error
    );
    diagnostic.source = "[pmc-analysis]";
    const diagnostics = [diagnostic];

    this.diagnosticCollection.set(vscode.Uri.file(filepath), diagnostics);
  }

  private reloadJungles(
    oldAnalysis: PreAnalysis | null,
    resources: JungleResourceMap | undefined | null
  ) {
    this.currentAnalysis = null;
    this.clearExtraWatchers();
    this.junglePromise = get_jungle(
      this.options.jungleFiles!,
      this.options,
      resources || undefined
    )
      .catch((e) => {
        this.resources = null;
        this.jungleResult = null;
        if (e instanceof Error) {
          const err: JungleError = e;
          if (err && err.buildDependencies) {
            this.buildRuleDependencies = err.buildDependencies;
            throw err;
          }
        }
        this.buildRuleDependencies = Object.fromEntries(
          this.options
            .jungleFiles!.split(";")
            .concat("barrels.jungle")
            .concat("manifest.xml")
            .map((file) => [
              normalize(path.resolve(this.options!.workspace!, file)),
              true,
            ])
        );
        throw e;
      })
      .then((jungleResult) => {
        this.jungleResult = jungleResult;
        if (!jungleResult) return;
        return this.runAnalysis(oldAnalysis);
      })
      .catch((e) => {
        this.addExtraWatchers();
        if (e instanceof Error) {
          this.diagnosticCollection.clear();
          this.diagnosticFromError(
            e,
            this.options
              .jungleFiles!.split(";")
              .map((file) =>
                normalize(path.resolve(this.options!.workspace!, file))
              )[0] || "<Unknown>"
          );
          return;
        }
        throw e;
      });
  }

  private addExtraWatchers() {
    if (!this.buildRuleDependencies) return;
    const filesToWatch = Object.keys(this.buildRuleDependencies);
    if (this.currentAnalysis) {
      filesToWatch.push(...Object.keys(this.currentAnalysis.fnMap));
    }
    if (this.resources) {
      filesToWatch.push(...Object.keys(this.resources));
    }
    const workspace = this.workspaceFolder.uri.fsPath;
    filesToWatch
      .map((file) => path.relative(workspace, file))
      .filter((file) => file.startsWith("."))
      .map((file) => normalize(path.dirname(path.resolve(workspace, file))))
      .sort()
      // uniquify, but also drop subfolders.
      // ie given foo and foo/bar, only keep foo.
      .reduce((result, dir) => {
        const i = result.length;
        if (
          !i ||
          (dir !== result[i - 1] && !dir.startsWith(result[i - 1] + "/"))
        ) {
          result.push(dir);
        }
        return result;
      }, [] as string[])
      .forEach((dir) => {
        const watcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(dir, "**/*")
        );
        const fileChange = (uri: vscode.Uri, content: false | null) => {
          this.onFilesUpdate([{ file: normalize(uri.fsPath), content }]);
        };

        this.extraWatchers.push(
          watcher,
          watcher.onDidChange((e) => fileChange(e, null)),
          watcher.onDidCreate((e) => fileChange(e, null)),
          watcher.onDidDelete((e) => fileChange(e, false))
        );
      });
  }

  private checkJungleSourcePath() {
    if (
      !this.jungleResult ||
      !isApplicationManifest(this.jungleResult.xml) ||
      !this.currentAnalysis ||
      vscode.workspace
        .getConfiguration("prettierMonkeyC", this.workspaceFolder)
        .get("disableJungleFixes") === true
    ) {
      return;
    }
    const { recommendedBaseSourcePath } = this.currentAnalysis;
    const first = this.options.jungleFiles?.split(";")[0];
    if (!first) return;
    const junglePath = path.resolve(this.options!.workspace!, first);

    const outputDir = this.options.outputPath ?? "bin/optimized";
    if (
      recommendedBaseSourcePath == null ||
      this.jungleEditsInProgress.get(junglePath) === recommendedBaseSourcePath
    ) {
      return;
    }
    this.jungleEditsInProgress.set(junglePath, recommendedBaseSourcePath);
    const jungleUri = vscode.Uri.file(junglePath);
    Promise.resolve(
      recommendedBaseSourcePath === false
        ? vscode.window.showInformationMessage(
            `Your monkey.jungle file includes "${outputDir}", which will contain generated sources. This will cause errors for non-optimized Garmin builds. It looks like you're already configuring *.sourcePath - please update your monkey.jungle to ensure that you're excluding the optimized files`,
            "Edit monkey.jungle",
            "Ignore",
            "Don't ask again"
          )
        : vscode.window.showInformationMessage(
            `Your monkey.jungle file includes "${outputDir}", which will contain generated sources. This will cause errors for non-optimized Garmin builds. Would you like to review the fixes to exclude the generated files?`,
            "Review Changes",
            "Ignore",
            "Don't ask again"
          )
    )
      .finally(() => this.jungleEditsInProgress.delete(junglePath))
      .then((selection): unknown => {
        if (selection === "Don't ask again") {
          return vscode.workspace
            .getConfiguration("prettierMonkeyC", this.workspaceFolder)
            .update(
              "disableJungleFixes",
              true,
              vscode.ConfigurationTarget.WorkspaceFolder
            );
        }
        if (
          recommendedBaseSourcePath !==
          this.currentAnalysis?.recommendedBaseSourcePath
        ) {
          return;
        }
        if (selection === "Edit monkey.jungle") {
          return vscode.workspace
            .openTextDocument(jungleUri)
            .then((doc) =>
              vscode.window.showTextDocument(doc, { preview: true })
            );
        }
        if (selection === "Review Changes") {
          return vscode.workspace.openTextDocument(jungleUri).then((doc) => {
            const content = doc.getText();

            const workspaceEdit = new vscode.WorkspaceEdit();

            let targetRange: [number, number];

            let rep = `base.sourcePath = "${recommendedBaseSourcePath}"`;
            let match = content.match(/^[ \t]*base.sourcePath.*$/m);
            if (match) {
              const index = match.index ?? 0;
              targetRange = [index, index + match[0].length];
            } else {
              match = content.match(/([\s\S]*^\s*project.*)$/m);
              const offset = match
                ? (match.index ?? 0) + match[0].length + 1
                : content.length;
              targetRange = [offset, offset];
              rep = `\n${rep}\n\n`;
            }
            workspaceEdit.replace(
              jungleUri,
              new vscode.Range(
                doc.positionAt(targetRange[0]),
                doc.positionAt(targetRange[1])
              ),
              rep,
              {
                label: "Apply Jungle Fixes",
                needsConfirmation: false,
              }
            );
            workspaceEdit.replace(
              jungleUri,
              new vscode.Range(
                doc.positionAt(content.length),
                doc.positionAt(content.length)
              ),
              "",
              {
                label: "Apply Jungle Fixes",
                needsConfirmation: true,
              }
            );
            return vscode.workspace.applyEdit(workspaceEdit, {
              isRefactoring: true,
            });
          });
        }
        return;
      })
      .catch(() => null);
  }

  private runAnalysis(oldAnalysis: PreAnalysis | null) {
    this.currentAnalysis = null;
    this.clearExtraWatchers();
    if (!this.jungleResult) {
      throw new Error("Missing jungleResult");
    }
    const { targets, resources, buildDependencies, xml, devices } =
      this.jungleResult;
    this.buildRuleDependencies = buildDependencies;
    this.resources = resources;
    if (this.disableAnalysis) {
      this.lastGoodAnalysis = null;
      return Promise.resolve();
    }
    return getProjectAnalysis(targets, oldAnalysis, xml, this.options, devices)
      .then((analysis) => {
        this.currentAnalysis = analysis;
        this.addExtraWatchers();
        const disableLiveAnalysis =
          vscode.workspace
            .getConfiguration("prettierMonkeyC", this.workspaceFolder)
            .get("disableLiveAnalysis") === true;

        this.checkJungleSourcePath();

        if ("state" in analysis) {
          this.lastGoodAnalysis = analysis;
          disableLiveAnalysis ||
            processDiagnostics(
              analysis.state.diagnostics,
              {},
              this.diagnosticCollection,
              "analysis"
            );
        } else {
          this.diagnosticCollection.clear();
        }

        if (!disableLiveAnalysis) {
          Object.entries(resources).forEach(
            ([file, rez_or_err]) =>
              rez_or_err instanceof Error &&
              this.diagnosticFromError(rez_or_err, file)
          );

          Object.entries(analysis.fnMap).forEach(([filepath, info]) => {
            if (info.parserError) {
              this.diagnosticFromError(info.parserError, filepath);
            }
          });
        }
      })
      .catch((e) => {
        if (e instanceof Error) {
          this.diagnosticCollection.clear();
          this.diagnosticFromError(e, "<unknown>");
          return;
        }
        throw e;
      });
  }

  public onFilesUpdate(files: Array<UpdateElem>) {
    if (!this.buildRuleDependencies) return;
    const analysis: PreAnalysis | null = this.currentAnalysis;
    files.forEach(({ file, content }) => {
      if (
        !content &&
        /\.(barrel|jungle)$/i.test(file) &&
        Object.entries(this.buildRuleDependencies).some(([k, v]) => {
          if (v !== true) return false;
          return (
            file.startsWith(k) &&
            file.length > k.length &&
            file[k.length] === "/"
          );
        })
      ) {
        this.buildRuleDependencies[file] = true;
      } else if (hasProperty(this.resources, file)) {
        if (content) {
          const rez = this.resources[file];
          if (!rez || rez.source === content) {
            if (this.currentUpdates) {
              // if there was an update to the file, and then this
              // change reverts that, we should delete the original
              // update.
              delete this.currentUpdates[file];
            }
            return;
          }
        }
      } else if (hasProperty(this.buildRuleDependencies, file)) {
        if (content) {
          const rez = this.buildRuleDependencies[file];
          if (!(rez instanceof xmlUtil.Document)) {
            // Ignore in memory changes to non-resource
            // buildRuleDependencies, because get_jungles always
            // reads from the file system.
            return;
          }
          if (rez.source === content) {
            if (this.currentUpdates) {
              // if there was an update to the file, and then this
              // change reverts that, we should delete the original
              // update.
              delete this.currentUpdates[file];
            }
            return;
          }
        }
      } else if (analysis && hasProperty(analysis.fnMap, file)) {
        const fileInfo = analysis.fnMap[file];
        if (!fileInfo || content === fileInfo.monkeyCSource) {
          if (this.currentUpdates) {
            // if there was an update to the file, and then this
            // change reverts that, we should delete the original
            // update.
            delete this.currentUpdates[file];
          }
          return;
        }
      } else if (content === false) {
        // A delete event. If a whole directory is deleted, we get
        // the event for the directory, but not for its contents.
        // So check that here...
        const update = Object.keys(analysis ? analysis.fnMap : {})
          .concat(Object.keys(this.buildRuleDependencies))
          .concat(this.resources ? Object.keys(this.resources) : [])
          .filter((f) => !normalize(path.relative(file, f)).startsWith("."))
          .map((f) => ({ file: f, content: false }) as const);
        update.length && this.onFilesUpdate(update);
        return;
      } else if (
        normalize(
          path.relative(this.workspaceFolder.uri.fsPath, file)
        ).startsWith(".")
      ) {
        // This file belongs to another project in the same
        // workspace. Ignore it.
        return;
      } else if (analysis && !file.endsWith(".mc")) {
        return;
      }

      if (!this.currentUpdates) {
        this.firstUpdateInBatch = Date.now();
        this.currentUpdates = {};
      }
      this.currentUpdates[file] = content;
    });
    if (this.currentTimer !== null) {
      clearTimeout(this.currentTimer);
      this.currentTimer = null;
    }
    if (this.currentUpdates) {
      const now = Date.now();
      if (now - this.firstUpdateInBatch > 1000) {
        this.doFilesUpdate();
      } else {
        // wait 200ms to collect more updates
        this.currentTimer = setTimeout(() => {
          this.currentTimer = null;
          this.doFilesUpdate();
        }, 200);
      }
    }
  }

  private doFilesUpdate() {
    if (!this.buildRuleDependencies) return;
    const files = this.currentUpdates;
    this.currentUpdates = null;
    if (!files) return;
    let analysis: PreAnalysis | null = this.currentAnalysis;
    let resources: JungleResourceMap = this.resources || {};
    let restart = false;
    Object.entries(files).forEach(([file, content]) => {
      if (hasProperty(resources, file)) {
        const rez = resources[file];
        if (!rez || content === rez.source) {
          return;
        }
        if (resources === this.resources) {
          resources = { ...resources };
        }
        if (!content) {
          // the file was deleted, or we don't know what
          // its contents are. Either way, just remove it
          // from the cache
          delete resources[file];
        } else {
          resources[file] = xmlUtil.parseXml(content, file);
        }
        restart = true;
        return;
      }
      if (hasProperty(this.buildRuleDependencies, file)) {
        const oldContent = this.buildRuleDependencies[file];
        if (oldContent instanceof xmlUtil.Document) {
          if (content === oldContent.source) {
            return;
          }
          if (resources === this.resources) {
            resources = { ...resources };
          }
          if (!content) {
            // the file was deleted, or we don't know what
            // its contents are. Either way, just remove it
            // from the cache
            delete this.buildRuleDependencies[file];
          } else {
            this.buildRuleDependencies[file] = xmlUtil.parseXml(content, file);
          }
        }
        restart = true;
        return;
      }
      if (analysis) {
        if (hasProperty(analysis.fnMap, file)) {
          const fileInfo = analysis.fnMap[file];
          if (!fileInfo) {
            return;
          }
          if (content !== fileInfo.monkeyCSource) {
            if (analysis === this.currentAnalysis) {
              analysis = { ...analysis, fnMap: { ...analysis.fnMap } };
            }
            if (content === false) {
              delete analysis.fnMap[file];
              restart = true;
            } else {
              const { ast: _a, monkeyCSource: _m, ...rest } = fileInfo;
              analysis.fnMap[file] = rest;
              if (content != null) {
                analysis.fnMap[file].monkeyCSource = content;
              }
            }
          }
        } else if (file.endsWith(".mc") && content !== false) {
          restart = true;
        }
      }
    });
    if (restart) {
      if (resources === this.resources) {
        resources = { ...resources };
      }
      Object.entries(this.buildRuleDependencies).forEach(([k, v]) => {
        if (v instanceof xmlUtil.Document) {
          resources[k] = v;
        }
      });
      this.reloadJungles(analysis, resources);
    } else if (analysis !== this.currentAnalysis) {
      this.junglePromise = this.runAnalysis(analysis);
    }
  }

  getAnalysis(): Promise<Analysis | PreAnalysis | null> {
    if (this.currentTimer !== null) {
      clearTimeout(this.currentTimer);
      this.currentTimer = null;
      this.doFilesUpdate();
    }
    return this.junglePromise.then(() => this.currentAnalysis);
  }

  getResources(): Promise<JungleResourceMap | null> {
    return this.getAnalysis().then(() => this.resources || null);
  }

  isWatching(file: string): boolean {
    return (this.currentAnalysis &&
      hasProperty(this.currentAnalysis.fnMap, file) &&
      this.currentAnalysis.fnMap[file]) ||
      (this.resources &&
        hasProperty(this.resources, file) &&
        this.resources[file])
      ? true
      : false;
  }

  getFunctionDocumentation() {
    if (!this.functionDocumentation) {
      this.functionDocumentation = getFunctionDocumentation(this.options).then(
        (doc) => doc && createDocumentationMap(doc)
      );
    }
    return this.functionDocumentation;
  }

  async getMarkdownFor(sn: StateNodeDecl): Promise<[string, string] | null> {
    if (!this.currentAnalysis || !("state" in this.currentAnalysis)) {
      return null;
    }
    const sdk = this.currentAnalysis.state.sdk;
    if (!sdk) return null;
    const docPath = makeToyboxLink(sn, sdk + "doc/");
    if (!docPath) return null;
    const [docFile, fragment] = docPath.split("#", 2);
    const remotePath =
      "https://developer.garmin.com/connect-iq/api-docs/" +
      docFile.replace(/^.*\/doc\//, "");
    let xmlPromise = this.documentXml?.get(docFile);
    if (!xmlPromise) {
      xmlPromise = readFile(docFile, "utf-8").then((content) => {
        content = content.replace(/<\/dl><\/dd>/g, "</dd></dl>");
        return parse(content);
      });
      if (!this.documentXml) this.documentXml = new Map();
      this.documentXml.set(docFile, xmlPromise);
    }
    return xmlPromise
      .then((html) => {
        if (fragment) {
          const element = html.querySelector(`#${fragment}`);
          if (!element) return null;
          const parent = element.parentNode?.clone() as HTMLElement | undefined;
          if (!parent) return element;
          if (element.tagName === "DT") {
            let keep = false;
            const children = parent.childNodes.filter((child) => {
              if (child.nodeType === NodeType.ELEMENT_NODE) {
                const ce = child as HTMLElement;
                if (ce.tagName === "DT") {
                  keep = ce.attrs.id === fragment;
                }
              }
              return keep;
            });
            parent.childNodes = children;
          }
          return parent;
        }
        const element = html.querySelector("#content");
        if (!element) return null;
        const result = element.clone() as HTMLElement;
        result.querySelector("#instance_method_details")?.remove();
        result.querySelector("#instance_attr_details")?.remove();
        result.querySelectorAll("a.summary_toggle").forEach((a) => a.remove());
        result.querySelectorAll("a.inheritanceTree").forEach((a) => a.remove());
        return result;
      })
      .then((html) => {
        if (!html) return null;
        const remotePage = remotePath.replace(/^.*\//, "");
        html.querySelectorAll("a").forEach((a) => {
          const href = a.getAttribute("href");
          if (href?.startsWith("#")) {
            a.setAttribute("href", remotePage + "\\" + href);
          }
        });
        return [html.removeWhitespace().innerHTML, remotePath] satisfies [
          string,
          string,
        ];
      })
      .catch(() => null);
  }
}

const projects: Record<string, Project> = {};

export function onSdkChange() {
  Object.values(projects).forEach((project) => project.onSdkChange());
}

// Given a URI, find or construct the corresponding
// MonkeyC project.
export function findRelatedProjects(entity: vscode.Uri) {
  // barrel files will often be outside the workspace of the file
  // that's using them; in that case, search the projects to see
  // if this is one of those files.
  const fsPath = normalize(entity.fsPath);
  const relatedProjects = Object.entries(projects).filter(([, p]) =>
    p.isWatching(fsPath)
  );
  const workspace = vscode.workspace.getWorkspaceFolder(entity);
  if (workspace) {
    const key = workspace.uri.toString();
    if (!relatedProjects.find(([k]) => k === key)) {
      if (hasProperty(projects, key)) {
        relatedProjects.push([key, projects[key]]);
      } else {
        const project = Project.create(workspace);
        if (project) {
          projects[key] = project;
          relatedProjects.unshift([key, project]);
        }
      }
    }
  }
  return relatedProjects.map(([, v]) => v);
}

export function findProject(entity: vscode.Uri) {
  const related = findRelatedProjects(entity);
  return related[0] ?? null;
}

export function initializeProjectManager(): vscode.Disposable[] {
  const fileChange = (
    uri: vscode.Uri,
    content: string | false | null = null
  ) => {
    Object.values(projects).forEach((project) =>
      project.onFilesUpdate([{ file: normalize(uri.fsPath), content }])
    );
  };
  const deleteProjects = () => {
    Object.entries(projects).forEach(([key, project]) => {
      delete projects[key];
      project.dispose();
    });
  };

  const fileSystemWatcher = vscode.workspace.createFileSystemWatcher("**/*");

  deleteProjects();
  vscode.workspace.workspaceFolders?.forEach((workspaceFolder) =>
    findProject(workspaceFolder.uri)
  );
  return [
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      e.removed.forEach((w) => {
        const key = w.uri.toString();
        if (hasProperty(projects, key)) {
          const project = projects[key];
          delete projects[key];
          project.dispose();
        }
      });
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (!e.contentChanges.length) return;
      fileChange(e.document.uri, e.document.getText());
    }),
    fileSystemWatcher,
    fileSystemWatcher.onDidChange((e) => fileChange(e, null)),
    fileSystemWatcher.onDidCreate((e) => fileChange(e, null)),
    fileSystemWatcher.onDidDelete((e) => fileChange(e, false)),
    new vscode.Disposable(deleteProjects),
  ];
}

export function skipToPosition(
  node: mctree.Node,
  position: vscode.Position,
  filename: string | null
) {
  if (!node.loc || node.type === "Program") return true;
  if (filename && node.loc.source && node.loc.source !== filename) {
    return false;
  }
  // skip over nodes that end before the range begins
  if (
    node.loc.end.line <= position.line ||
    (node.loc.end.line === position.line + 1 &&
      node.loc.end.column <= position.character)
  ) {
    return false;
  }
  return (
    node.loc.start.line <= position.line ||
    (node.loc.start.line === position.line + 1 &&
      node.loc.start.column <= position.character + 1)
  );
}

function hasLocations(lookupDefs: LookupDefinition[]) {
  return lookupDefs.some((r) =>
    r.results.some((sn) => (isStateNode(sn) ? sn.node : sn)?.loc)
  );
}

async function findItemsByRange(
  state: ProgramStateAnalysis,
  ast: mctree.Program,
  filename: string,
  position: vscode.Position,
  typeMap: TypeMap | null | undefined,
  findSingleDefinition: boolean
) {
  const singleDef = (node: mctree.Node, results: LookupDefinition[]) => {
    if (state.inType) return true;
    if (node.type === "Identifier") {
      return results.every((r) =>
        r.results.every(
          (sn) =>
            isStateNode(sn) && sn.node && "id" in sn.node && sn.node.id === node
        )
      );
    }
    if (node.type === "MemberExpression") {
      const [, base] = lookupWithType(state, node.object, typeMap);
      return base
        ? base.every((lookupDef) =>
            lookupDef.results.every((sn) => sn.type === "ClassDeclaration")
          )
        : false;
    }
    return false;
  };
  const result: {
    node: mctree.Node;
    results: LookupDefinition[];
    /*
     * We set the singleDef flag to indicate that the thing selected can
     * only refer to this result.
     *  - a call such as `f()` in a class method
     *    might refer to any f defined in any class extending this one. But
     *    a Base.f() in a class hierarchy can only refer to the f
     *    we found here.
     *  - if we clicked on the definition of f in class Base, it definitely
     *    refers to that function; so we don't want to find references to
     *    overrides of f.
     */
    singleDef: boolean;
  }[] = [];
  await visitReferences(
    state,
    ast,
    null,
    false,
    (node, results, error) => {
      if (node.loc && !error && results.length) {
        result.push({
          node,
          results,
          singleDef: singleDef(node, results),
        });
      }
      return undefined;
    },
    true,
    (node) => skipToPosition(node, position, filename),
    typeMap,
    findSingleDefinition
  );
  while (true) {
    const res = result.pop();
    if (!res) return null;
    const next = result[result.length - 1];
    // check to see if we're looking at a new expression, which should
    // actually refer to an initialize definition, rather than the class
    // itself.
    if (
      next &&
      res.results.every((r) =>
        r.results.every((sn) => sn.type === "ClassDeclaration")
      ) &&
      next.results.every((r) =>
        r.results.every(
          (sn) => sn.type === "FunctionDeclaration" && sn.name === "initialize"
        )
      ) &&
      hasLocations(next.results)
    ) {
      next.singleDef = true;
      return next;
    }
    if (hasLocations(res.results)) {
      return res;
    }
  }
}

type AnalysisInfo = {
  analysis: Analysis;
  ast: mctree.Program;
  fileName: string;
  isLastGood: boolean;
  project: Project;
};

function analysisForProject(
  project: Project,
  filePath: string,
  useLastGood = false
): Promise<AnalysisInfo> {
  return project.getAnalysis().then((analysisIn) => {
    let analysis: Analysis;
    let isLastGood = false;
    try {
      if (!analysisIn) {
        throw new Error("Project analysis not found");
      }
      if (!("state" in analysisIn)) {
        throw new Error("Project contains errors");
      }
      analysis = analysisIn;
    } catch (ex) {
      if (!useLastGood || !project.lastGoodAnalysis) {
        throw ex;
      }
      analysis = project.lastGoodAnalysis;
      isLastGood = true;
    }
    const fileName = normalize(filePath);
    const ast = hasProperty(analysis.fnMap, fileName)
      ? analysis.fnMap[fileName]?.ast
      : (hasProperty(project.resources, fileName) ||
          fileName === analysis.state?.manifestXML?.prolog?.loc?.source) &&
        analysis.state.rezAst;
    if (!ast) {
      throw new Error(
        hasProperty(project.buildRuleDependencies, fileName)
          ? "Symbols can only be looked up in the project's monkeyc files"
          : `Document ${fileName} not found in project`
      );
    }
    return { analysis, ast, fileName, isLastGood, project };
  });
}

export function findAnalysis<T>(
  document: vscode.TextDocument,
  callback: (
    analysis: Analysis,
    ast: mctree.Program,
    fileName: string,
    isLastGood: boolean,
    project: Project
  ) => T,
  useLastGood = false
): Promise<Awaited<T>> {
  const project = findProject(document.uri);
  if (!project) return Promise.reject("No project found");
  return analysisForProject(project, document.uri.fsPath, useLastGood).then(
    ({ analysis, ast, fileName, isLastGood, project }) =>
      Promise.resolve(callback(analysis, ast, fileName, isLastGood, project))
  );
}

function compareLocations(r1: vscode.Location, r2: vscode.Location) {
  const s1 = r1.uri.toString();
  const s2 = r2.uri.toString();
  if (s1 < s2) return -1;
  if (s1 > s2) return 1;
  return (
    r1.range.start.compareTo(r2.range.start) ||
    r2.range.end.compareTo(r1.range.end)
  );
}

export function filterLocations(locations: vscode.Location[]) {
  return locations
    .sort(compareLocations)
    .filter(
      (cur, index, arr) => !index || compareLocations(cur, arr[index - 1])
    );
}

export function findRelatedClassItems(
  results: LookupDefinition[],
  analysis: Analysis,
  includeSuperClasses = false
) {
  const newResults = new Map<StateNode | null, Set<StateNodeDecl>>();
  results.forEach((lookupDefn) => {
    lookupDefn.results.forEach((sn) => {
      if (sn.type === "FunctionDeclaration") {
        const name = sn.name;
        const owner = sn.stack?.at(-1);
        if (name && owner?.sn.type === "ClassDeclaration") {
          const findExtra = (sc: ClassStateNode) => {
            let decls = sc.decls?.[name];
            if (!decls?.length) return;
            const productMask = sn.productMask;
            if (productMask != null) {
              decls = decls.filter((d) => {
                return (
                  d.type !== "FunctionDeclaration" ||
                  d.productMask == null ||
                  (d.productMask & productMask) !== 0n
                );
              });
            }
            const r = newResults.get(sc);
            if (r) {
              decls.forEach((d) => r.add(d));
            } else {
              newResults.set(sc, new Set(decls));
            }
          };

          const otherClasses = [
            owner.sn,
            ...generateClassListFromMask(
              analysis.state,
              owner.sn.descendantClassMask
            ),
          ];
          if (includeSuperClasses) {
            otherClasses.push(
              ...generateClassListFromMask(
                analysis.state,
                owner.sn.ancestorClassMask
              )
            );
          }
          otherClasses.forEach(findExtra);
          return;
        }
      }
      const r = newResults.get(lookupDefn.parent);
      if (r) {
        r.add(sn);
      } else {
        newResults.set(lookupDefn.parent, new Set([sn]));
      }
    });
  });
  return Array.from(newResults).map(([parent, results]) => ({
    parent,
    results: Array.from(results),
  }));
}

function findDefinitionForProjects(
  filePath: string,
  position: vscode.Position,
  findSingleDefinition: boolean,
  projects: Project[]
) {
  return Promise.all(
    projects.map((project) => analysisForProject(project, filePath))
  ).then((results) =>
    Promise.all(
      results.map(async ({ analysis, ast, fileName, project }) => {
        const result = await findItemsByRange(
          analysis.state,
          ast,
          fileName,
          position,
          analysis.typeMap,
          findSingleDefinition
        );
        if (!result) {
          throw new Error("No symbol found");
        }
        const node = visitorNode(result.node);
        if (node.type !== "Identifier") {
          throw new Error(`Unexpected node type '${node.type}'`);
        }
        const results = result.singleDef
          ? result.results
          : findRelatedClassItems(result.results, analysis);

        return {
          node,
          results,
          analysis,
          project,
        };
      })
    )
  );
}

function findDefinitionHelper(
  filePath: string,
  position: vscode.Position,
  findSingleDefinition: boolean,
  projects: Project[]
) {
  return findDefinitionForProjects(
    filePath,
    position,
    findSingleDefinition,
    projects
  ).then(async (results): Promise<typeof results> => {
    // we found all the projects that contain the file whose symbol we're
    // looking up, but if any of the definitions are in a shared file (eg a
    // barrel), there may be yet more projects involved.
    const defns = new Map<string, Set<string>>();
    results.forEach((result) =>
      result.results.forEach((lookupDef) =>
        lookupDef.results.forEach((sn) => {
          const root = isStateNode(sn) ? sn.node : sn;
          if (!root) return;
          const id = "id" in root ? root.id : root;
          const node = id?.type === "BinaryExpression" ? id.left : id;
          const source = node?.loc?.source;
          if (source) {
            const posSet = defns.get(source);
            const pos = `${node.loc?.start.line ?? 0}:${
              node.loc?.start.column ?? 0
            }`;
            if (posSet) {
              posSet.add(pos);
            } else {
              defns.set(source, new Set([pos]));
            }
          }
        })
      )
    );

    const handledProjects = new Set(results.map((result) => result.project));
    const projectsToProcess = new Map<Project, Set<string>>();
    defns.forEach((posSet, filePath) => {
      findRelatedProjects(vscode.Uri.file(filePath)).forEach((project) => {
        if (handledProjects.has(project)) return;
        let existingPos = projectsToProcess.get(project);
        if (!existingPos) {
          existingPos = new Set();
          projectsToProcess.set(project, existingPos);
        }
        posSet.forEach((pos) => existingPos!.add(`${filePath}:${pos}`));
      });
    });
    const newResults = await Promise.all(
      Array.from(projectsToProcess).map(([project, fileSet]) =>
        Promise.all(
          Array.from(fileSet).map((fileWithPos) => {
            const match = fileWithPos.match(/^(.*):(\d+):(\d+)$/);
            if (!match) return Promise.resolve([]);
            return findDefinitionForProjects(
              match[1],
              new vscode.Position(
                parseInt(match[2]) - 1,
                parseInt(match[3]) - 1
              ),
              findSingleDefinition,
              [project]
            ).catch(() => []);
          })
        )
      )
    );
    return results.concat(newResults.flat(2));
  });
}

export function findDefinition(
  document: vscode.TextDocument,
  position: vscode.Position,
  findSingleDefinition: boolean
) {
  return findDefinitionHelper(
    document.uri.fsPath,
    position,
    findSingleDefinition,
    findRelatedProjects(document.uri)
  );
}

export function currentWorkspace(
  ws?: string | vscode.WorkspaceFolder
): vscode.WorkspaceFolder {
  if (ws) {
    if (typeof ws === "string") {
      const wsf = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(ws));
      if (!wsf) throw new Error(`No workspace at ${ws}`);
      return wsf;
    }
    return ws;
  }

  if (vscode.workspace.workspaceFolders?.length === 1) {
    return vscode.workspace.workspaceFolders[0];
  }

  if (vscode.window.activeTextEditor) {
    const wsf = vscode.workspace.getWorkspaceFolder(
      vscode.window.activeTextEditor.document.uri
    );
    if (wsf) {
      return wsf;
    }
  }
  throw new Error(`No workspace found`);
}

export function getOptimizerBaseConfig(
  ws?: string | vscode.WorkspaceFolder
): BuildConfig {
  const workspaceFolder = currentWorkspace(ws);
  const workspace = normalize(workspaceFolder.uri.fsPath);
  const config: Record<string, unknown> = { workspace };
  let prettier: Record<string, unknown> | null = null;

  const mcConfig = vscode.workspace.getConfiguration(
    "monkeyC",
    workspaceFolder
  );
  for (const i of [
    "jungleFiles",
    "developerKeyPath",
    "typeCheckLevel",
    "optimizationLevel",
    "compilerOptions",
    "compilerWarnings",
  ] as const) {
    if (mcConfig[i]) config[i] = mcConfig[i];
  }

  let strictTypeCheck =
    config.typeCheckLevel?.toString().toLowerCase() === "strict";

  const configKeys = buildConfigDescription.flatMap((desc) =>
    Object.entries(desc.properties).flatMap(([key, value]) =>
      !/^tasks|launch$/.test(value.scope) ? key : []
    )
  );

  const pmcConfig = vscode.workspace.getConfiguration(
    "prettierMonkeyC",
    workspaceFolder
  );

  for (const i of configKeys) {
    if (pmcConfig[i] !== undefined) {
      if (i !== "typeCheckLevel" || pmcConfig[i] !== "Default") {
        config[i] = pmcConfig[i];
      }
    }
  }
  if (config.typeCheckLevel?.toString().toLowerCase() === "strict") {
    strictTypeCheck = true;
  }
  if (
    strictTypeCheck &&
    (!config.strictTypeCheck ||
      config.strictTypeCheck.toString().toLowerCase() === "default")
  ) {
    config.strictTypeCheck = "On";
  }

  const prettierConfig = vscode.workspace.getConfiguration(
    "prettier",
    workspaceFolder
  );
  for (const i of [
    "printWidth",
    "tabWidth",
    "useTabs",
    "trailingComma",
    "bracketSpacing",
    "requirePragma",
    "insertPragma",
  ]) {
    if (prettierConfig[i]) {
      if (!prettier) {
        prettier = {};
      }
      prettier[i] = prettierConfig[i];
    }
  }
  if (prettier) {
    config.prettier = prettier;
  }
  config.extensionVersion = extensionVersion;
  return config;
}

export function processDiagnostics(
  optimizerDiags: ProgramState["diagnostics"],
  diagnostics: Record<string, vscode.Diagnostic[]>,
  diagnosticCollection: vscode.DiagnosticCollection,
  tag: string,
  callback?: (
    diagnostic: NonNullable<ProgramState["diagnostics"]>[string][number],
    rel: string
  ) => void,
  workspace?: string
) {
  if (!optimizerDiags) return;
  const rangeFromLoc = (loc: mctree.SourceLocation) =>
    new vscode.Range(
      loc.start.line - 1,
      loc.start.column - 1,
      loc.end.line - 1,
      loc.end.column - 1
    );

  const existingUris = new Set(
    Array.from(diagnosticCollection).map(([uri]) => uri.toString())
  );
  const diagsToSet = Object.entries(optimizerDiags).map(([file, diags]) => {
    const rel = workspace ? path.relative(workspace, file) : file;
    diags.forEach((diag) => {
      const range = rangeFromLoc(diag.loc);
      const diagnostic = new vscode.Diagnostic(
        range,
        `${diag.message}`,
        diag.type === "UNNECESSARY"
          ? vscode.DiagnosticSeverity.Hint
          : diag.type === "ERROR"
            ? vscode.DiagnosticSeverity.Error
            : diag.type === "WARNING"
              ? vscode.DiagnosticSeverity.Warning
              : vscode.DiagnosticSeverity.Information
      );
      if (diag.type === "UNNECESSARY") {
        diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
      }
      diagnostic.source = `[pmc-${tag}]`;
      if (diag.extra) {
        diagnostic.code = {
          target: vscode.Uri.parse(diag.extra.uri),
          value: diag.extra.message,
        };
      }
      if (diag.related) {
        diagnostic.relatedInformation = [];
        diag.related.forEach((rel) =>
          diagnostic.relatedInformation?.push(
            new vscode.DiagnosticRelatedInformation(
              new vscode.Location(
                vscode.Uri.file(rel.loc.source),
                rangeFromLoc(rel.loc)
              ),
              rel.message
            )
          )
        );
      }

      if (!hasProperty(diagnostics, rel)) {
        diagnostics[rel] = [];
      }
      diagnostics[rel].push(diagnostic);
      callback && callback(diag, file);
    });
    const uri = vscode.Uri.file(file);
    existingUris.delete(uri.toString());
    return [uri, diagnostics[rel]] as [vscode.Uri, vscode.Diagnostic[]];
  });
  diagsToSet.push(
    ...Array.from(existingUris).map(
      (uri) => [vscode.Uri.parse(uri), []] as [vscode.Uri, vscode.Diagnostic[]]
    )
  );
  diagnosticCollection.set(diagsToSet);
}
