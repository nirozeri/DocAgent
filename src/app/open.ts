import { spawn } from "node:child_process";

/** Open a file or URL with the system's default app (browser, Finder…). Best effort. */
export function openInBrowser(target: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [target]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", target]]
    : ["xdg-open", [target]];
  try {
    spawn(cmd, args as string[], { detached: true, stdio: "ignore" }).on("error", () => undefined).unref();
  } catch {
    // nothing to do — the path is printed for the user anyway
  }
}

/** Show a file or folder in Finder / Explorer / the file manager. */
export function revealInFileManager(target: string): void {
  if (process.platform === "darwin") {
    spawn("open", ["-R", target], { detached: true, stdio: "ignore" }).on("error", () => undefined).unref();
  } else if (process.platform === "win32") {
    spawn("explorer", [`/select,${target}`], { detached: true, stdio: "ignore" }).on("error", () => undefined).unref();
  } else {
    openInBrowser(target.replace(/\/[^/]*$/, ""));
  }
}
