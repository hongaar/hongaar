#!/usr/bin/env node
// Renders the "Work" and "Education" sections of index.html and README.md
// from a LinkedIn data export.
//
// 1. LinkedIn → Settings → Data privacy → Get a copy of your data.
// 2. Copy Positions.csv and Education.csv from the export into data/linkedin/.
// 3. Add any new company or school to data/organizations.json (url + logo).
// 4. Run `yarn linkedin` (CI does this on push to main).

import { readFile, writeFile, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_POSITIONS = 5;

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, newlines).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  text = text.replace(/^﻿/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// Some LinkedIn CSVs start with a few lines of notes: find the header row.
async function readCsv(file, requiredColumn) {
  const path = join(ROOT, "data", "linkedin", file);
  if (!(await exists(path))) return [];
  const rows = parseCsv(await readFile(path, "utf8"));
  const headerIndex = rows.findIndex((r) => r.includes(requiredColumn));
  if (headerIndex === -1) {
    throw new Error(`${file}: no "${requiredColumn}" column found`);
  }
  const header = rows[headerIndex].map((h) => h.trim());
  return rows
    .slice(headerIndex + 1)
    .filter((r) => r.some((v) => v.trim()))
    .map((r) =>
      Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])),
    );
}

// "Mar 2019", "2019", "2019-03" → sortable number (yyyymm), or null.
function parseDate(value) {
  if (!value) return null;
  const year = value.match(/\b(\d{4})\b/);
  if (!year) return null;
  const month = MONTHS.indexOf(value.slice(0, 3).toLowerCase()) + 1;
  const isoMonth = value.match(/^\d{4}-(\d{2})/);
  const m = month || (isoMonth ? Number(isoMonth[1]) : 0);
  return Number(year[1]) * 100 + m;
}

function years(start, end, ongoingLabel) {
  const from = start ? Math.floor(start / 100) : null;
  const to = end ? Math.floor(end / 100) : ongoingLabel;
  if (!from) return to ? String(to) : "";
  if (from === to) return String(from);
  return `${from} – ${to}`;
}

const escape = (s) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

async function load() {
  const organizations = JSON.parse(
    await readFile(join(ROOT, "data", "organizations.json"), "utf8"),
  );
  const missing = new Set();
  const org = (name) => {
    const entry = organizations[name];
    if (!entry) missing.add(name);
    return { name, url: entry?.url ?? "", logo: entry?.logo ?? "" };
  };

  const positions = (await readCsv("Positions.csv", "Company Name"))
    .map((p) => ({
      org: org(p["Company Name"]),
      title: p["Title"],
      start: parseDate(p["Started On"]),
      end: parseDate(p["Finished On"]),
    }))
    .sort(
      (a, b) =>
        (b.end ?? Infinity) - (a.end ?? Infinity) ||
        (b.start ?? 0) - (a.start ?? 0),
    )
    // Merge consecutive roles at the same company into one row.
    .reduce((rows, p) => {
      const last = rows.at(-1);
      if (last?.org.name === p.org.name) {
        last.title = [last.title, p.title].filter(Boolean).join(", ");
        last.start = Math.min(last.start ?? Infinity, p.start ?? Infinity);
      } else {
        rows.push({ ...p });
      }
      return rows;
    }, [])
    .slice(0, MAX_POSITIONS)
    .map((p) => ({ ...p, years: years(p.start, p.end, "now") }));

  const education = (await readCsv("Education.csv", "School Name"))
    .map((e) => ({
      org: org(e["School Name"]),
      title: e["Degree Name"],
      start: parseDate(e["Start Date"]),
      end: parseDate(e["End Date"]),
    }))
    .sort(
      (a, b) =>
        (b.end ?? Infinity) - (a.end ?? Infinity) ||
        (b.start ?? 0) - (a.start ?? 0),
    )
    .map((e) => ({ ...e, years: years(e.start, e.end, "") }));

  for (const name of missing) {
    console.warn(
      `warning: "${name}" is not in data/organizations.json (no logo or link)`,
    );
  }
  return { positions, education };
}

function htmlItem({ org, title, years }) {
  const logo = org.logo
    ? `<img class="logo" src="${escape(org.logo)}" alt="" />`
    : `<span class="logo initial" aria-hidden="true">${escape(
        org.name[0] ?? "",
      )}</span>`;
  const body = `${logo}
          <span class="text">
            <span class="name">${escape(org.name)}</span>
            ${title ? `<small>${escape(title)}</small>` : ""}
          </span>
          <span class="years">${escape(years)}</span>`;
  return org.url
    ? `      <li>
        <a href="${escape(org.url)}">
          ${body}
        </a>
      </li>`
    : `      <li>
        <span class="row">
          ${body}
        </span>
      </li>`;
}

function htmlSection(heading, items) {
  if (!items.length) return "";
  return `
    <h2>${heading}</h2>
    <ul class="timeline">
${items.map(htmlItem).join("\n")}
    </ul>
`;
}

function mdItem({ org, title, years }) {
  const logo = org.logo
    ? `<img src="${escape(org.logo)}" width="20" height="20" alt="" />`
    : "";
  const name = `<code>${escape(org.name)}</code>`;
  return `  <tr>
    <td width="28" valign="top">${logo}</td>
    <td valign="top">${
      org.url ? `<a href="${escape(org.url)}">${name}</a>` : name
    }${title ? `<br /><sub>${escape(title)}</sub>` : ""}</td>
    <td align="right" valign="top"><sub>${escape(years)}</sub></td>
  </tr>`;
}

function mdSection(heading, items) {
  if (!items.length) return "";
  return `\n#### ${heading}\n\n<table>\n${items
    .map(mdItem)
    .join("\n")}\n</table>\n`;
}

function replaceBetween(text, file, start, end, content) {
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  if (from === -1 || to === -1 || to < from) {
    throw new Error(`${file}: markers ${start} … ${end} not found`);
  }
  return text.slice(0, from + start.length) + content + text.slice(to);
}

const { positions, education } = await load();

const START = "<!-- linkedin:start -->";
const END = "<!-- linkedin:end -->";

const indexPath = join(ROOT, "index.html");
const index = await readFile(indexPath, "utf8");
await writeFile(
  indexPath,
  replaceBetween(
    index,
    "index.html",
    START,
    END,
    `${htmlSection("Work", positions)}${htmlSection(
      "Education",
      education,
    )}\n    `,
  ),
);

const readmePath = join(ROOT, "README.md");
const readme = await readFile(readmePath, "utf8");
await writeFile(
  readmePath,
  replaceBetween(
    readme,
    "README.md",
    START,
    END,
    `\n${mdSection("Work", positions)}${mdSection("Education", education)}\n`,
  ),
);

console.log(
  `Rendered ${positions.length} positions and ${education.length} schools.`,
);
