import {
  LookupDefinition,
  mctree,
  StateNodeDecl,
} from "@markw65/monkeyc-optimizer";
import {
  declKey,
  generateClassListFromMask,
  hasProperty,
  isStateNode,
  lookupWithType,
  visitorNode,
  visitReferences,
} from "@markw65/monkeyc-optimizer/api.js";
import * as vscode from "vscode";
import {
  filterLocations,
  findDefinition,
  findRelatedClassItems,
  normalize,
} from "./project-manager.js";

function isToyboxItem(result: StateNodeDecl) {
  if (
    result.type === "ModuleDeclaration"
      ? Array.from(result.nodes.keys()).some(
          (node) => node.loc?.source === "api.mir"
        )
      : (isStateNode(result) ? result.node : result)?.loc?.source === "api.mir"
  ) {
    return true;
  }

  if (!isStateNode(result)) return false;
  const name = result.name;
  const top = result.stack?.at(-1);
  if (!top || !name) return false;
  const { sn } = top;
  if (sn.type === "ClassDeclaration") {
    const superClass = sn.superClass;
    if (!superClass) return false;
    if (superClass === true) {
      throw new Error(
        `Can't rename member ${result.name} of class ${sn.name} with unknown superclass`
      );
    }
    return superClass.some((c) => {
      return (
        hasProperty(c.decls, result.name) &&
        c.decls[result.name].some(isToyboxItem)
      );
    });
  }
  return false;
}

export class MonkeyCRenameRefProvider
  implements vscode.RenameProvider, vscode.ReferenceProvider
{
  private getRenameInfo(
    document: vscode.TextDocument,
    position: vscode.Position
  ) {
    return findDefinition(document, position, false).then((results) =>
      Promise.all(
        results.map(({ node, results, analysis }) => {
          if (node && results) {
            if (node.name === "$") {
              throw new Error(`Can't rename the global module`);
            }
            const unsafe = !results.every(({ parent, results }) => {
              if (results.some(isToyboxItem)) {
                throw new Error(`Cannot rename Toybox entity '${node.name}'`);
              }
              // - Anything other than a var/const, func or enum value can be
              //   renamed wherever its declared.
              // - an identifier defined in a block (a local) or function
              //   (a parameter) can always be renamed.
              // - an identifier defined in a module can be renamed unless
              //   the program uses its symbol in unknown ways.
              return (
                !results.some(
                  (r) =>
                    r.type === "VariableDeclarator" ||
                    r.type === "EnumStringMember" ||
                    r.type === "FunctionDeclaration"
                ) ||
                (parent &&
                  (parent.type === "BlockStatement" ||
                    parent.type === "FunctionDeclaration")) ||
                ((!parent ||
                  parent.type === "ModuleDeclaration" ||
                  parent.type === "Program") &&
                  !hasProperty(analysis.state.exposed, node.name))
              );
            });

            results = findRelatedClassItems(results, analysis, true);
            return {
              id: node,
              results,
              analysis,
              unsafe,
            };
          }
          return Promise.reject(new Error("No renamable symbol found"));
        })
      )
    );
  }

  prepareRename(
    document: vscode.TextDocument,
    position: vscode.Position,
    _cancellationToken: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.Range> {
    return this.getRenameInfo(document, position)
      .then((results) =>
        results.filter(({ id }, i, arr) => {
          return arr[i - 1]?.id?.name !== id.name;
        })
      )
      .then((results) => {
        if (results.length !== 1) {
          throw new Error("Inconsistent rename info across different projects");
        }
        const [{ id }] = results;
        return new vscode.Range(
          id.loc!.start.line - 1,
          id.loc!.start.column - 1,
          id.loc!.end.line - 1,
          id.loc!.end.column - 1
        );
      });
  }

  provideRenameEdits(
    document: vscode.TextDocument,
    position: vscode.Position,
    newName: string,
    _token: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.WorkspaceEdit> {
    return this.getRenameInfo(document, position)
      .then(async (renames) => {
        let needsConfirmation = false;
        const locations: vscode.Location[] = [];
        for (const { id, results, analysis, unsafe } of renames) {
          unsafe && (needsConfirmation = true);
          const asts = results.every(
            ({ parent }) =>
              parent &&
              (parent.type === "BlockStatement" ||
                parent.type === "FunctionDeclaration")
          )
            ? [analysis.fnMap[normalize(document.uri.fsPath)].ast]
            : Object.values(analysis.fnMap)
                .map(({ ast }) => ast)
                .concat(analysis.state.rezAst ? [analysis.state.rezAst] : []);
          if (asts.every((ast) => ast != null)) {
            const newResults = new Map<
              ReturnType<typeof declKey>,
              StateNodeDecl
            >();
            const append = (defs: LookupDefinition[]) => {
              for (const def of defs) {
                for (const d of def.results) {
                  const key = declKey(d);
                  if (!newResults.has(key)) newResults.set(key, d);
                }
              }
            };
            append(results);
            const nodeSet = new Set<mctree.Node>();
            let size = 0;
            while (true) {
              const newSize = newResults.size;
              if (size === newSize) break;
              size = newSize;
              const defsToFind = [
                {
                  parent: results[0].parent,
                  results: Array.from(newResults.values()),
                },
              ];

              for (const ast of asts) {
                await visitReferences(
                  analysis.state,
                  ast!,
                  id.name,
                  defsToFind,
                  (node, defs) => {
                    append(defs);
                    const n = visitorNode(node);
                    nodeSet.add(n);
                    return undefined;
                  },
                  true,
                  null,
                  analysis.typeMap
                );
              }
            }
            nodeSet.forEach((n) => {
              const loc = n.loc!;
              locations.push(
                new vscode.Location(
                  vscode.Uri.file(loc.source!),
                  new vscode.Range(
                    loc.start.line - 1,
                    loc.start.column - 1,
                    loc.end.line - 1,
                    loc.end.column - 1
                  )
                )
              );
            });
          }
        }
        const edits = new vscode.WorkspaceEdit();
        const meta = needsConfirmation
          ? { needsConfirmation, label: "Needs Verification" }
          : undefined;
        filterLocations(locations).forEach((loc) =>
          edits.replace(loc.uri, loc.range, newName, meta)
        );
        return edits;
      })
      .catch(() => null);
  }

  provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    _context: vscode.ReferenceContext,
    _token: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.Location[]> {
    return findDefinition(document, position, false).then(
      async (definitions) => {
        const references: vscode.Location[] = [];
        for (const { node, results, analysis } of definitions) {
          if (node && results) {
            const isLocal = results.every(
              ({ parent }) =>
                parent &&
                (parent.type === "BlockStatement" ||
                  parent.type === "FunctionDeclaration")
            );
            const asts = isLocal
              ? [analysis.fnMap[normalize(document.uri.fsPath)].ast]
              : Object.values(analysis.fnMap)
                  .map(({ ast }) => ast)
                  .concat(analysis.state.rezAst ? [analysis.state.rezAst] : []);
            const defnSet = new Set(
              results.flatMap((r) => r.results.map((sn) => declKey(sn)))
            );
            const superSet: typeof defnSet = new Set();
            results.forEach((result) =>
              result.results.forEach((sn) => {
                if (isStateNode(sn)) {
                  const name = sn.name;
                  const owner = sn.stack?.at(-1);
                  if (
                    name &&
                    owner?.sn.type === "ClassDeclaration" &&
                    owner.sn.superClass
                  ) {
                    generateClassListFromMask(
                      analysis.state,
                      owner.sn.ancestorClassMask
                    ).forEach((klass) =>
                      klass.decls?.[name]?.forEach((d) =>
                        superSet.add(declKey(d))
                      )
                    );
                  }
                }
              })
            );
            for (const ast of asts) {
              if (!ast) return;
              await visitReferences(
                analysis.state,
                ast,
                node.name,
                null,
                (node, results) => {
                  if (
                    !results.some((r) =>
                      r.results.some((result) => {
                        const key = declKey(result);
                        // if the node matches one of the definitions, its a reference
                        if (defnSet.has(key)) return true;
                        // if its a NewExpression, the type was exact, so definitely not
                        // a match
                        if (node.type === "NewExpression") return false;
                        // if it doesn't match a definition in a superclass, it can't be
                        // a reference to the defns of interest
                        if (!superSet.has(key)) return false;
                        // if its not a MemberExpression, it's not restricted, so it might
                        // be a reference
                        if (node.type !== "MemberExpression") return true;
                        const [, base] = lookupWithType(
                          analysis.state,
                          node.object,
                          analysis.typeMap
                        );
                        if (!base) return true;
                        return !base.every((lookupDef) =>
                          lookupDef.results.every(
                            (sn) => sn.type === "ClassDeclaration"
                          )
                        );
                      })
                    )
                  ) {
                    return;
                  }
                  const n = visitorNode(node);
                  const loc = n.loc!;
                  references.push(
                    new vscode.Location(
                      vscode.Uri.file(loc.source!),
                      new vscode.Range(
                        loc.start.line - 1,
                        loc.start.column - 1,
                        loc.end.line - 1,
                        loc.end.column - 1
                      )
                    )
                  );
                  return undefined;
                },
                false,
                null,
                analysis.typeMap
              );
            }
          }
        }
        return filterLocations(references);
      }
    );
  }
}
