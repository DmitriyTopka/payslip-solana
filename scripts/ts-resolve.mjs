// lib files import each other without extensions (bundler style). Node needs ".ts".
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

registerHooks({
  resolve(spec, ctx, next) {
    // "@/lib/x" as in tsconfig paths, so route handlers can be called from the checks.
    if (spec.startsWith("@/")) return next(pathToFileURL(path.join(ROOT, spec.slice(2)) + (path.extname(spec) ? "" : ".ts")).href, ctx);
    if (spec.startsWith(".") && !path.extname(spec) && ctx.parentURL?.includes("/lib/")) return next(spec + ".ts", ctx);
    return next(spec, ctx);
  },
});
