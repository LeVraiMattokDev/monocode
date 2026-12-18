import {
  bindGeminiSession,
  cancelGeminiTurn,
  forgetGeminiSession,
  respondGeminiApproval,
  sendGeminiTurn,
  steerGeminiTurn,
  stopGeminiSession,
} from "./gemini";
import { refreshGeminiCatalog } from "./geminiCatalog";
import { registerHarness, type HarnessAdapter } from "../../core/registry";

export const geminiAdapter: HarnessAdapter = {
  id: "gemini",
  live: true,
  canSteer: false,
  sendTurn: sendGeminiTurn,
  steerTurn: steerGeminiTurn,
  cancelTurn: cancelGeminiTurn,
  respondApproval: respondGeminiApproval,
  stopSession: stopGeminiSession,
  forgetSession: forgetGeminiSession,
  bindSession: bindGeminiSession,
  refreshCatalog: refreshGeminiCatalog,
};

let registered = false;

export function ensureGeminiRegistered(): void {
  if (registered) return;
  registerHarness(geminiAdapter);
  registered = true;
}
