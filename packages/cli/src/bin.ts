#!/usr/bin/env node
import { NodeRuntime } from "@effect/platform-node";
import { runCli } from "./main.ts";

NodeRuntime.runMain(runCli(process.argv.slice(2)));
