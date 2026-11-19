import { createConfig } from "@markw65/project-utils";

const config = createConfig(
  {
    react: false,
    dirs: ["src", "test"],
  },
  { ignores: ["vscode-server/"] },
  { rules: { "import-x/no-cycle": "off" } }
);

export default config;
