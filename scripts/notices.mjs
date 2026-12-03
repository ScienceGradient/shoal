#!/usr/bin/env node
// Writes app/THIRD-PARTY-NOTICES.txt, which every build of the desktop app carries: the Rust crates and page packages
// built into it (its fonts among them) and the other third-party material it holds, grouped by license, each with its
// version, where its source is published, and the copyright lines from its own license files.
//
//   node scripts/notices.mjs [output file]       (or, in app/: pnpm notices)
//
// It needs cargo, pnpm and the page's node_modules (pnpm install in app/). A package's own license and notice files
// are used; a package that ships no text for its license gets the standard text from scripts/licences/<SPDX id>.txt,
// and a license with neither stops the script.
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = path.join(ROOT, "app");
const TEXTS = path.join(ROOT, "scripts", "licences");
// The targets a release builds the app for (.github/workflows/release.yml)
const TARGETS = ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-pc-windows-msvc"];
const RULE = "=".repeat(80);
const LINE = "-".repeat(80);

// Where a package lets its users choose, the first of these it ships a text for: MIT keeps most packages together
const PREFERRED = ["MIT", "Apache-2.0", "BSD-3-Clause", "BSD-2-Clause", "ISC", "Zlib", "Unicode-3.0", "BSL-1.0"];

// The wording that starts each license, as flat() writes it
const KINDS = new Map([
  ["Apache-2.0", /apache license version 2\.0/],
  ["MPL-2.0", /mozilla public license,? version 2\.0/],
  ["CDLA-Permissive-2.0", /community data license agreement - permissive - version 2\.0/],
  ["Unicode-3.0", /unicode license v3/],
  ["OFL-1.1", /sil open font license/],
  ["BSL-1.0", /boost software license - version 1\.0/],
  ["Zlib", /this software is provided 'as-is', without any express or implied warranty/],
  ["BSD-3-Clause", /redistribution and use in source and binary forms.*neither the name/],
  ["BSD-2-Clause", /redistribution and use in source and binary forms/],
  ["ISC", /permission to use, copy, modify, and(\/or)? distribute this software for any purpose .{0,40}granted, provided/],
  ["0BSD", /permission to use, copy, modify, and\/or distribute this software for any purpose .{0,40}granted\./],
  ["MIT", /permission is hereby granted, free of charge, to any person obtaining a copy of this software/],
  ["CC0-1.0", /cc0 1\.0 universal/],
  ["Unlicense", /this is free and unencumbered software released into the public domain/],
]);

// A line that states a copyright, as opposed to a license sentence that mentions copyright
const COPYRIGHT =
  /^\s*(copyright\b(?!\W*$)(?!\s+(notices?|holders?|owners?|and|law|laws|statement|licen[cs]e|protection|of|in|to)\b)|\(c\)\s*\d{4}|©)/i;
// The placeholder line in a license's standard text
const TEMPLATE = /[[{<](yyyy|year|dates?|owner|copyright holders?|name of copyright owner)[\]}>]/i;

const NOTES = {
  "MPL-2.0":
    "The packages under this license are used unmodified; the source code of each is\navailable at the address given with it.",
};

const INTRO = `Third-party notices for Shoal Workbench, the Shoal desktop app

Shoal Workbench is released under the MIT License (see LICENSE and NOTICE). It
is built with the software below, grouped by license. Each package is listed
with its version, where its source is published, and the copyright lines from
its own license files. A package whose own license text differs from the
standard one is listed under its own text.

This file is written by scripts/notices.mjs.
`;

// A license written as a source comment reads the same without the comment marks
const uncomment = (line) => line.replace(/^\s*(\/\/+|\/\*+|\*+\/?|#+|;+)/, "");
const isCopyright = (line) => COPYRIGHT.test(uncomment(line));

export function copyrightLines(text) {
  return text
    .split("\n")
    .filter((line) => isCopyright(line) && !TEMPLATE.test(line))
    .map((line) => uncomment(line).trim());
}

// The text in one line, lower case and without its copyright lines: what two copies of a license are compared by
function flat(text) {
  return text
    .split("\n")
    .filter((line) => !isCopyright(line))
    .map(uncomment)
    .join(" ")
    .toLowerCase()
    .replace(/https?:\/\//g, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\{/g, "[")
    .replace(/\}/g, "]")
    .replace(/[-=*_#]{3,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function kindsOf(text) {
  const t = flat(text);
  const kinds = new Set([...KINDS].filter(([, wording]) => wording.test(t)).map(([id]) => id));
  if (kinds.has("BSD-3-Clause")) kinds.delete("BSD-2-Clause");
  return kinds;
}

// A license's text from where its own wording starts, so that a title or a preamble above it does not count
function body(text, id) {
  const t = flat(text);
  const at = t.search(KINDS.get(id));
  return at < 0 ? t : t.slice(at);
}

// Whether a package's copy of a license is the standard text, give or take its title and copyright lines. After the
// terms, an Apache license may keep all, part or none of the appendix that says how to apply it.
export function isStandard(text, id, standard) {
  const [own, ownAppendix = ""] = body(text, id).split("end of terms and conditions");
  const [terms, appendix = ""] = body(standard, id).split("end of terms and conditions");
  return (
    Math.abs(own.length - terms.length) <= 40 &&
    (own.includes(terms) || terms.includes(own)) &&
    appendix.includes(ownAppendix.trim())
  );
}

// The licenses a package's SPDX expression has us follow: every part of an AND, and of an OR the alternative it ships
// texts for, preferring MIT
export function pick(expression, shipped = new Set()) {
  const tokens = expression
    .replace(/\//g, " OR ")
    .match(/[()]|[^\s()]+/g)
    .map((t) => (/^(and|or|with)$/i.test(t) ? t.toUpperCase() : t));
  const order = (id) => (PREFERRED.includes(id) ? PREFERRED.indexOf(id) : PREFERRED.length);
  const rank = (ids) => (ids.every((id) => shipped.has(id)) ? 0 : 100) + Math.max(...ids.map(order));
  let i = 0;
  const term = () => {
    if (tokens[i] === "(") {
      i++;
      const ids = any();
      i++;
      return ids;
    }
    const id = tokens[i++];
    if (tokens[i] === "WITH") i += 2;
    return [id];
  };
  const all = () => {
    let ids = term();
    while (tokens[i] === "AND") {
      i++;
      ids = [...ids, ...term()];
    }
    return ids;
  };
  const any = () => {
    const options = [all()];
    while (tokens[i] === "OR") {
      i++;
      options.push(all());
    }
    return options.reduce((best, option) => (rank(option) < rank(best) ? option : best));
  };
  return [...new Set(any())];
}

function read(file) {
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

// A package's license and notice files; a NOTICE file is always carried as it is
function licenceFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((file) => /^(licen[cs]e|copying|notice|unlicense)/i.test(file) && !/\.spdx$/i.test(file))
    .filter((file) => fs.statSync(path.join(dir, file)).isFile())
    .sort()
    .map((file) => {
      const text = read(path.join(dir, file));
      return { file, text, kinds: /^notice/i.test(file) ? new Set() : kindsOf(text) };
    });
}

function standardText(id) {
  const file = path.join(TEXTS, `${id}.txt`);
  return fs.existsSync(file) ? read(file) : null;
}

// The third-party crates the app's binary links on each target a release builds: the normal dependencies of the
// workspace
function crates() {
  const found = new Map();
  for (const target of TARGETS) {
    const args = ["metadata", "--format-version", "1", "--locked", "--filter-platform", target];
    const meta = JSON.parse(execFileSync("cargo", args, { cwd: APP, maxBuffer: 1 << 28 }));
    const packages = new Map(meta.packages.map((p) => [p.id, p]));
    const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
    const members = new Set(meta.workspace_members);
    const seen = new Set();
    const stack = [...members];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some((k) => k.kind === null)) stack.push(dep.pkg);
    }
    for (const id of seen) {
      if (members.has(id)) continue;
      const p = packages.get(id);
      const url = /crates\.io-index|index\.crates\.io/.test(String(p.source))
        ? `https://crates.io/crates/${p.name}/${p.version}`
        : p.repository || p.source;
      found.set(`${p.name}@${p.version}`, {
        name: p.name,
        version: p.version,
        license: p.license ?? "NOASSERTION",
        dir: path.dirname(p.manifest_path),
        url,
      });
    }
  }
  return [...found.values()];
}

// `pnpm licenses list --prod --json`. Run from a pnpm script (`pnpm notices`) it is that pnpm, started by its own
// program; else `pnpm` as the shell finds it: on Windows its launcher is a batch file (pnpm.cmd), which Node starts
// only through a shell. The words are fixed, so nothing of anyone's reaches that shell.
function pnpmLicenses() {
  const args = ["licenses", "list", "--prod", "--json"];
  const options = { cwd: APP, maxBuffer: 1 << 28 };
  const own = process.env.npm_execpath;
  return own && /pnpm\.c?js$/.test(own)
    ? execFileSync(process.execPath, [own, ...args], options)
    : execSync(`pnpm ${args.join(" ")}`, options);
}

// The page's production packages, the fonts among them
function pagePackages() {
  const list = JSON.parse(pnpmLicenses());
  return Object.values(list).flatMap((entries) =>
    entries.flatMap((e) =>
      e.paths.map((dir) => {
        const { version } = JSON.parse(read(path.join(dir, "package.json")));
        return { name: e.name, version, license: e.license, dir, url: `https://www.npmjs.com/package/${e.name}/v/${version}` };
      }),
    ),
  );
}

// What the app holds that no package manager lists
function others() {
  const toolchain = read(path.join(ROOT, "rust-toolchain.toml")).match(/channel\s*=\s*"([^"]+)"/)[1];
  return [
    {
      name: "Rust standard library",
      version: toolchain,
      license: "MIT OR Apache-2.0",
      url: "https://github.com/rust-lang/rust",
      copyright: ["Copyright (c) The Rust Project Contributors"],
    },
    {
      name: "Lobe Icons (client icons)",
      version: "",
      license: "MIT",
      url: "https://github.com/lobehub/lobe-icons",
      copyright: ["Copyright (c) 2023 LobeHub"],
    },
    {
      name: "OpenAI Codex (model catalog entries)",
      version: "",
      license: "Apache-2.0",
      url: "https://github.com/openai/codex",
      dir: path.join(APP, "crates", "shoal-sources", "src", "resources"),
    },
    // webview2-com-sys links Microsoft's WebView2 loader into the Windows build (WebView2LoaderStatic.lib, from the
    // Microsoft.Web.WebView2 package). Its license is BSD-3-Clause in form, its third condition naming Microsoft
    // Corporation; the crate ships no copy of it.
    {
      name: "Microsoft WebView2 loader (Windows build)",
      version: "",
      license: "BSD-3-Clause",
      url: "https://www.nuget.org/packages/Microsoft.Web.WebView2",
      copyright: ["Copyright (C) Microsoft Corporation. All rights reserved."],
    },
  ];
}

function collect(packages) {
  const groups = new Map();
  const group = (id) => {
    if (!groups.has(id)) groups.set(id, { standard: [], variants: new Map() });
    return groups.get(id);
  };
  const missing = [];
  const fallbacks = [];
  for (const p of packages) {
    const files = p.dir ? licenceFiles(p.dir) : [];
    const shipped = new Set(files.flatMap((f) => [...f.kinds]));
    const declared = new Set(p.license.match(/[^\s()/]+/g).filter((t) => !/^(and|or|with)$/i.test(t)));
    const ids = pick(p.license, shipped);
    const used = (f) => ids.some((id) => f.kinds.has(id));
    const alternative = (f) => f.kinds.size > 0 && [...f.kinds].every((k) => declared.has(k));
    const entry = {
      name: p.name,
      version: p.version,
      url: p.url,
      copyright: p.copyright ?? [...new Set(files.filter((f) => f.kinds.size).flatMap((f) => copyrightLines(f.text)))],
      notices: files.filter((f) => !used(f) && !alternative(f)),
    };
    ids.forEach((id, n) => {
      const e = n === 0 ? entry : { ...entry, notices: [] };
      const texts = files.filter((f) => f.kinds.has(id));
      const standard = standardText(id);
      if (!texts.length) {
        if (!standard) missing.push(`${p.name} ${p.version}: ${id}`);
        if (p.dir && !p.copyright) fallbacks.push(`${p.name} ${p.version} (${id})`);
        group(id).standard.push(e);
      }
      for (const f of texts) {
        if (standard && isStandard(f.text, id, standard)) {
          group(id).standard.push(e);
          continue;
        }
        const key = body(f.text, id);
        const variants = group(id).variants;
        if (!variants.has(key)) variants.set(key, { text: f.text, entries: [] });
        variants.get(key).entries.push(e);
      }
    });
  }
  if (missing.length)
    throw new Error(`No license text for:\n  ${missing.join("\n  ")}\nAdd it as scripts/licences/<SPDX id>.txt.`);
  return { groups, fallbacks };
}

const indent = (text, by) =>
  text
    .replace(/^(\s*\n)+/, "")
    .trimEnd()
    .split("\n")
    .map((line) => (line.trim() ? by + line : ""));

function entryLines(e) {
  return [
    [e.name, e.version].filter(Boolean).join(" "),
    `  ${e.url}`,
    ...e.copyright.map((line) => `  ${line}`),
    ...e.notices.flatMap((f) => [`  ${f.file}:`, ...indent(f.text, "    ")]),
    "",
  ];
}

function block(text, entries) {
  const sorted = [...new Map(entries.map((e) => [`${e.name} ${e.version}`, e])).values()].sort((a, b) =>
    `${a.name.toLowerCase()} ${a.version}` < `${b.name.toLowerCase()} ${b.version}` ? -1 : 1,
  );
  return [...indent(text, ""), "", "Used by:", "", ...sorted.flatMap(entryLines), LINE, ""];
}

// How many packages a license covers, and the licenses in the order the file lists them: the most used first
const size = (g) =>
  new Set([...g.standard, ...[...g.variants.values()].flatMap((v) => v.entries)].map((e) => `${e.name} ${e.version}`))
    .size;
const ordered = (groups) => [...groups].sort(([a, x], [b, y]) => size(y) - size(x) || (a < b ? -1 : 1));

function render(groups) {
  const out = [INTRO];
  for (const [id, g] of ordered(groups)) {
    out.push(RULE, `${id} (${size(g)} ${size(g) === 1 ? "package" : "packages"})`, RULE, "");
    if (NOTES[id]) out.push(NOTES[id], "");
    if (g.standard.length) out.push(...block(standardText(id), g.standard));
    for (const v of g.variants.values()) {
      // Shared by several packages, the text loses its copyright lines: each package lists its own
      const text = v.entries.length > 1 ? v.text.split("\n").filter((line) => !isCopyright(line)).join("\n") : v.text;
      out.push(...block(text, v.entries));
    }
  }
  return out.join("\n");
}

function main() {
  const output = path.resolve(process.argv[2] ?? path.join(APP, "THIRD-PARTY-NOTICES.txt"));
  const packages = [...crates(), ...pagePackages(), ...others()];
  const { groups, fallbacks } = collect(packages);
  const text = render(groups);
  fs.writeFileSync(output, text);
  console.log(`Wrote ${output}: ${Buffer.byteLength(text)} bytes, ${packages.length} packages`);
  console.log(`By license: ${ordered(groups).map(([id, g]) => `${id} ${size(g)}`).join(", ")}`);
  if (fallbacks.length) console.log(`Standard text used, no license file shipped (${fallbacks.length}): ${fallbacks.join(", ")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
