#!/usr/bin/env node
// Structural profile resolution uses the bundled token assets.
// A resolution receipt records provenance; it does not measure contrast
// or prove composition safety.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { BUNDLE_NAME, BundlePublicationError, publishBundle } from './design-bundle.mjs';

import { fail, readJsonFile, readProfileBytes, resolveProfile, ResolveError } from './resolve-profile.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOKENS_DIR = path.join(SCRIPT_DIR, "..", "assets", "tokens");
function parseArgs(argv) {
  const args = { profile: null, outDir: null, profileStdin: false, emitJson: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--profile" || arg === "--out-dir") {
      const value = argv[i + 1];
      if (value === undefined) fail("missing-argument-value", { argument: arg });
      if (arg === "--profile") args.profile = value;
      else args.outDir = value;
      i += 1;
    } else if (arg === "--profile-stdin") {
      if (args.profileStdin) fail("duplicate-argument", { argument: arg });
      args.profileStdin = true;
    } else if (arg === "--emit-json") {
      if (args.emitJson) fail("duplicate-argument", { argument: arg });
      args.emitJson = true;
    } else {
      fail("unknown-argument", { argument: arg });
    }
  }
  if ((args.profileStdin || args.emitJson) && (!args.profileStdin || !args.emitJson || args.profile || args.outDir)) fail("mixed-input-output-modes", {});
  return args;
}

// A synchronous read of a pipe fails with EAGAIN when the caller has not written yet.
async function readStandardInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.profile && !args.profileStdin) {
    fail("profile-not-declared", {
      hint: "pass --profile <path-to-design-profile.json>; never invent values",
    });
  }
  const profile = args.profileStdin ? readProfileBytes(await readStandardInput())
    : readJsonFile(args.profile, "profile-unreadable", "profile-parse-failed");
  const { css, receipt } = resolveProfile(profile, TOKENS_DIR);
  if (args.emitJson) {
    process.stdout.write(`${JSON.stringify({ css, receipt })}\n`);
    return;
  }
  const outDir = args.outDir ?? path.dirname(path.resolve(args.profile));
  publishBundle(outDir, { css, receipt });

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      variation: receipt.variation,
      roleCount: receipt.roleCount,
      resolutionDigest: receipt.resolutionDigest,
      bundle: BUNDLE_NAME,
    })}\n`,
  );
}

try {
  await main();
} catch (error) {
  if (error instanceof BundlePublicationError) {
    process.stderr.write(`${JSON.stringify({ ok: false, reason: "bundle-publication-failed", detail: { publication: error.publication, code: error.cause?.code, message: error.cause?.message } })}\n`);
    process.exit(1);
  }
  if (error instanceof ResolveError) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, reason: error.reason, detail: error.detail ?? {} })}\n`,
    );
    process.exit(1);
  }
  process.stderr.write(
    `${JSON.stringify({ ok: false, reason: "unexpected-error", detail: String(error?.stack ?? error) })}\n`,
  );
  process.exit(1);
}
