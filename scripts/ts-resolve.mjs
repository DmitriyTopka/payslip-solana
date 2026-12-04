// lib files import each other without extensions (bundler style). Node needs ".ts".
import { registerHooks } from "node:module";
import path from "node:path";

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith(".") && !path.extname(spec) && ctx.parentURL?.includes("/lib/")) return next(spec + ".ts", ctx);
    return next(spec, ctx);
  },
});
