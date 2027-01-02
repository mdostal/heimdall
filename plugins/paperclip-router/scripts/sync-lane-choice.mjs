// Copies Heimdall's plain lane-choice function into this package so the
// published plug-in needs no other Heimdall package. The source of truth stays
// src/core/lane-choice.ts at the repo root; it has no imports.
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "..", "..", "..", "src", "core", "lane-choice.ts");
const target = join(here, "..", "src", "lane-choice.ts");

if (existsSync(source)) copyFileSync(source, target);
else if (!existsSync(target)) throw new Error(`lane-choice.ts not found at ${source}`);
