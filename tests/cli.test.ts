import { describe, it, expect } from "vitest";
import { Command } from "commander";

describe("CLI", () => {
  it("parses repo path argument", () => {
    const program = new Command();
    program.argument("<repo-path>").option("-o, --output <dir>").option("--ci");
    program.parse(["./my-repo", "--ci"], { from: "user" });
    expect(program.args[0]).toBe("./my-repo");
    expect(program.opts()["ci"]).toBe(true);
  });

  it("parses output option", () => {
    const program = new Command();
    program.argument("<repo-path>").option("-o, --output <dir>");
    program.parse(["./repo", "-o", "./docs"], { from: "user" });
    expect(program.opts()["output"]).toBe("./docs");
  });

  it("parses multiple formats", () => {
    const program = new Command();
    program.argument("<repo-path>").option("-f, --formats <formats...>");
    program.parse(["./repo", "-f", "html", "markdown"], { from: "user" });
    expect(program.opts()["formats"]).toEqual(["html", "markdown"]);
  });

  it("parses exclude patterns", () => {
    const program = new Command();
    program.argument("<repo-path>").option("-e, --exclude <patterns...>");
    program.parse(["./repo", "-e", "node_modules", "dist"], { from: "user" });
    expect(program.opts()["exclude"]).toEqual(["node_modules", "dist"]);
  });
});
