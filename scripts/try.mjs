// Runs the extension's real settings.js against the Anthropic API, so a prompt
// change can be checked on both models before a release. PopClip's globals are
// stubbed: the paste lands in this script's output instead of an app.
//
//   ANTHROPIC_API_KEY=... node scripts/try.mjs [options] [sample files...]
//
// Options:
//   --action "Improve Writing"   a menu title or a Translate language (default: every action, plus Spanish)
//   --model smart|fast           default: both
//   --runs N                     runs per combination (default: 1)
//   --tone professional          default: default
//
// With no sample files it runs every file in scripts/samples. Each run is a
// real API call billed to the key, so the full default matrix costs a few cents.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS = path.join(here, "..", "Claudepleaser.popclipext", "settings.js");
const SAMPLES = path.join(here, "samples");

const args = process.argv.slice(2);
const opts = { action: null, model: null, runs: 1, tone: "default" };
const files = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--action") opts.action = args[++i];
  else if (a === "--model") opts.model = args[++i];
  else if (a === "--runs") opts.runs = Number(args[++i]);
  else if (a === "--tone") opts.tone = args[++i];
  else files.push(a);
}

const key = process.env.ANTHROPIC_API_KEY;
if (!key) {
  console.error("Set ANTHROPIC_API_KEY to an Anthropic API key.");
  process.exit(1);
}

const samples = files.length
  ? files
  : fs.readdirSync(SAMPLES).filter(f => f.endsWith(".txt")).sort().map(f => path.join(SAMPLES, f));

// PopClip ships axios; this stand-in has the one call settings.js makes and
// fails the same way (error.response carries status, data and headers).
const axios = {
  async post(url, body, cfg) {
    const res = await fetch(url, {
      method: "POST",
      headers: cfg.headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.timeout)
    });
    const data = await res.json();
    if (!res.ok) {
      const error = new Error(`HTTP ${res.status}`);
      error.response = { status: res.status, data, headers: Object.fromEntries(res.headers) };
      throw error;
    }
    return { data };
  }
};

function loadActions() {
  const context = {
    require: () => axios,
    exports: {},
    popclip: { settingsRequiredError: message => new Error(message) },
    print: () => {},
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    console
  };
  vm.runInNewContext(fs.readFileSync(SETTINGS, "utf8"), context);
  const menu = context.exports.actions[0].submenu.filter(item => !item.separator);
  const translate = menu.find(item => item.title === "Translate").submenu.filter(item => !item.separator);
  return { context, menu, translate };
}

const { menu, translate } = loadActions();
const actionTitles = opts.action
  ? [opts.action]
  : menu.filter(item => item.code).map(item => item.title).concat("Spanish");
const models = opts.model ? [opts.model] : ["smart", "fast"];

for (const title of actionTitles) {
  if (!menu.concat(translate).some(item => item.title === title)) {
    console.error(`No action called "${title}".`);
    process.exit(1);
  }
}

async function runOnce(title, model, sample) {
  // A fresh load per run, so one run's popclip stub can't leak into another.
  const { context, menu, translate } = loadActions();
  const action = menu.concat(translate).find(item => item.title === title);
  let output = null;
  context.popclip.modifiers = { shift: false };
  context.popclip.pasteText = async text => { output = text; };
  context.popclip.copyText = async text => { output = text; };
  try {
    await action.code({ text: fs.readFileSync(sample, "utf8") }, { claudeapikey: key, model, tone: opts.tone });
  } catch (error) {
    output = "ERROR: " + error.message;
  }
  return output;
}

const jobs = [];
for (const sample of samples) {
  for (const title of actionTitles) {
    for (const model of models) {
      for (let run = 1; run <= opts.runs; run++) {
        jobs.push({ sample, title, model, run });
      }
    }
  }
}

// A few at a time: enough to finish quickly, few enough to stay under rate limits.
const results = new Array(jobs.length);
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const index = next++;
    const job = jobs[index];
    results[index] = await runOnce(job.title, job.model, job.sample);
  }
}
await Promise.all(Array.from({ length: 4 }, worker));

jobs.forEach((job, index) => {
  const runLabel = opts.runs > 1 ? ` · run ${job.run}` : "";
  console.log(`--- ${path.basename(job.sample)} · ${job.title} · ${job.model}${runLabel}`);
  console.log(results[index]);
  console.log("");
});
