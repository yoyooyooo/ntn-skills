#!/usr/bin/env node
import { hasActiveSkillScriptProcess } from "@ntn-skills/core";
import { Exit, Runtime } from "effect";
import { runCli } from "./main.ts";

const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
  let interruptingSignal: "SIGINT" | "SIGTERM" | null = null;

  const onSignal = (sig: "SIGINT" | "SIGTERM") => {
    if (hasActiveSkillScriptProcess()) {
      return;
    }
    interruptingSignal = sig;
    fiber.interruptUnsafe(fiber.id);
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");

  fiber.addObserver((exit) => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    teardown(exit, (code) => {
      if (interruptingSignal !== null && Exit.isFailure(exit)) {
        process.exit(interruptingSignal === "SIGTERM" ? 143 : 130);
      }
      const finalCode =
        code !== 0
          ? code
          : typeof process.exitCode === "number" && process.exitCode !== 0
            ? process.exitCode
            : 0;
      if (interruptingSignal !== null || finalCode !== 0) {
        process.exit(finalCode);
      }
    });
  });

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
});

const rawArgv = process.argv.slice(2);
const needsStdin =
  rawArgv[0] === "mcp" ||
  rawArgv.includes("--wizard") ||
  (rawArgv.includes("run") && (rawArgv.includes("--stdin") || rawArgv.includes("--stdin=true")));
if (!needsStdin && !process.stdin.isTTY) {
  process.stdin.pause();
  if (typeof (process.stdin as { unref?: () => void }).unref === "function") {
    (process.stdin as { unref: () => void }).unref();
  }
}

runMain(runCli(rawArgv));
