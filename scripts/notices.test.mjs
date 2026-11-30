import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { copyrightLines, isStandard, kindsOf, pick } from "./notices.mjs";

const TEXTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "licences");
const standard = (id) => fs.readFileSync(path.join(TEXTS, `${id}.txt`), "utf8");

test("an OR takes the alternative the package ships a text for, preferring MIT; an AND keeps every part", () => {
  assert.deepEqual(pick("MIT OR Apache-2.0"), ["MIT"]);
  assert.deepEqual(pick("Apache-2.0 OR MIT", new Set(["Apache-2.0"])), ["Apache-2.0"]);
  assert.deepEqual(pick("MIT/Apache-2.0"), ["MIT"]);
  assert.deepEqual(pick("Apache-2.0 / MIT"), ["MIT"]);
  assert.deepEqual(pick("(MIT OR Apache-2.0) AND Unicode-3.0"), ["MIT", "Unicode-3.0"]);
  assert.deepEqual(pick("Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT"), ["MIT"]);
  assert.deepEqual(pick("Apache-2.0 AND ISC"), ["Apache-2.0", "ISC"]);
  assert.deepEqual(pick("CC0-1.0 OR MIT-0 OR Apache-2.0", new Set(["CC0-1.0"])), ["CC0-1.0"]);
});

test("copyright lines are the lines that state one, not license sentences or placeholders", () => {
  const isc = standard("ISC").replace("Copyright <year> <owner>", "Copyright 2018 Callum Oakley");
  assert.deepEqual(copyrightLines(isc), ["Copyright 2018 Callum Oakley"]);
  assert.deepEqual(copyrightLines("ISC License\n\ncopyright notice and this permission notice appear in all copies."), []);
  assert.deepEqual(copyrightLines(standard("Apache-2.0")), []);
  assert.deepEqual(copyrightLines("Copyright {yyyy} {name of copyright owner}\n  copyright:\n"), []);
  assert.deepEqual(copyrightLines("// Copyright 2015-2016 Brian Smith.\n//\n"), ["Copyright 2015-2016 Brian Smith."]);
  assert.deepEqual(copyrightLines("Copyright © 2005-2020 Rich Felker, et al.\n(c) 2019 Jane Roe"), [
    "Copyright © 2005-2020 Rich Felker, et al.",
    "(c) 2019 Jane Roe",
  ]);
});

test("each standard text is recognised as its own license, and as the standard text", () => {
  for (const file of fs.readdirSync(TEXTS)) {
    const id = path.basename(file, ".txt");
    assert.deepEqual([...kindsOf(standard(id))], [id], file);
    assert.ok(isStandard(standard(id), id, standard(id)), file);
  }
});

test("a copy is standard give or take its title, copyright lines and Apache's appendix; added terms are not", () => {
  const mit = standard("MIT");
  const own = mit.replace("MIT License", "The MIT License (MIT)").replace("<year> <copyright holders>", "2015 A. Gallant");
  assert.ok(isStandard(own, "MIT", mit));
  assert.ok(!isStandard(`${mit}\nThis project also contains code from another project, under its terms.\n`, "MIT", mit));

  const apache = standard("Apache-2.0");
  const terms = apache.slice(0, apache.indexOf("END OF TERMS AND CONDITIONS") + 27);
  assert.ok(isStandard(terms, "Apache-2.0", apache));
  assert.ok(isStandard(apache.replace(/\[/g, "{").replace(/\]/g, "}"), "Apache-2.0", apache));
  assert.ok(!isStandard(`${apache}\n${standard("BSD-3-Clause")}`, "Apache-2.0", apache));
});
