const path = require("path");
const Mocha = require("mocha");
const { glob } = require("glob");

function run() {
  // Create the mocha test
  const mocha = new Mocha({
    ui: "tdd",
    color: true,
  });

  const testsRoot = path.resolve(
    __dirname,
    "..",
    "..",
    "build",
    "test",
    "suite"
  );

  return glob("**/**.test.js", { cwd: testsRoot }).then((files) => {
    // Add files to the test suite
    files.forEach((f) => mocha.addFile(path.resolve(testsRoot, f)));

    // Run the mocha test
    return new Promise((resolve, reject) => {
      try {
        mocha.run((failures) => {
          if (failures > 0) {
            return reject(new Error(`${failures} tests failed.`));
          }
          resolve();
        });
      } catch (e) {
        reject(e);
      }
    });
  });
}

module.exports = {
  run,
};
