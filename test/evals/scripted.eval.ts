import { digest } from "../../src/rules.js";
import { graderVersion } from "../../src/evals/grade.js";
import { register } from "../../src/evals/suite.js";
import { replay } from "./scripted.js";

register("scripted", async (c) => ({
  ...(await replay(c.id)),
  version: {
    model: "scripted",
    semgrepImage: "scripted",
    nodeImage: "scripted",
    rules: "scripted",
    fixtures: digest(JSON.stringify(c)),
    runtime: "scripted",
    ...graderVersion(c),
  },
}));
