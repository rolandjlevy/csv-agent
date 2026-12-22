"use client";

import { useCallback, useRef, useState } from "react";
import Papa from "papaparse";
import type { AgentEvent, AgentMessage } from "@lib/agent-core";
import type { AdaptProfile, AgentStats, AgentStatus, CsvInfo } from "@/types/agent";
import {
  CANONICAL_COLUMNS,
  canonicalPreview,
  countTransactions,
  parseFromHeader,
  type RawPreview,
} from "@/lib/canonical-preview";
import {
  findMatchingProfile,
  getMerchantMap,
  mergeMerchantMap,
  saveProfile as persistProfile,
  setMerchantOverride,
  type SavedProfile,
} from "@/lib/saved-profiles";
import { decodeCsvFile } from "@/lib/decode-csv";

const MAX_FILE_SIZE = 3.5 * 1024 * 1024; // keep below the host's 4.5MB request limit
// The CSV travels inside a JSON body, where quotes and line breaks are escaped
// and so take more room than in the file itself.
const MAX_JSON_BYTES = 4_000_000;

// Fired by runRecipe() instead of waiting on QuestionPanel input. Phrasing
// matches the exact "P&L / profit / management-accounts" trigger the agent
// loop's system prompt already keys off (lib/agent-core.js), so generate_pl
// reliably fires without any change to that file.
const RECIPE_QUESTION = "Give me the profit & loss for the most recent period in this data.";

type CsvRow = Record<string, string>;

// Mirrors the synthetic NDJSON line src/app/api/agent/route.ts emits itself
// (not part of the agent loop's own AgentEvent union).
interface MerchantClassificationEvent {
  type: "merchant_classification";
  merchantMap: Record<string, string>;
  newKeys: string[];
}

interface CanonicalDataEvent {
  type: "canonical_data";
  csv: string;
}

function parseCsvText(text: string): { columns: string[]; rows: CsvRow[] } {
  const result = Papa.parse<CsvRow>(text, { header: true, skipEmptyLines: true });
  if (result.errors.length > 0) {
    throw new Error(result.errors[0].message);
  }
  return { columns: result.meta.fields ?? [], rows: result.data };
}

export function useAgent() {
  const [status, setStatus] = useState<AgentStatus>("idle");
  const [steps, setSteps] = useState<AgentEvent[]>([]);
  const [answer, setAnswer] = useState<string | null>(null);
  const [stats, setStats] = useState<AgentStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [csvInfo, setCsvInfo] = useState<CsvInfo | null>(null);
  const [previewRows, setPreviewRows] = useState<CsvRow[]>([]);
  const [question, setQuestion] = useState<string | null>(null);

  // Adapt-stage state: the detected profile awaiting the user's confirmation,
  // the file name, and a raw (array-mode) preview that drives the editable
  // panel's live canonical preview.
  const [profile, setProfile] = useState<AdaptProfile | null>(null);
  const [rawPreview, setRawPreview] = useState<RawPreview | null>(null);
  const [fileName, setFileName] = useState<string>("");
  // Set when a saved profile matches this file's detected bank name — the
  // confirm panel pre-fills from it (instead of the freshly detected
  // mapping) and shows where the pre-filled values came from.
  const [savedProfileMatch, setSavedProfileMatch] = useState<SavedProfile | null>(null);
  // The saved profile name this session is writing merchant classifications
  // into, if any — set when the user confirms a profile they chose to
  // remember. Drives whether the known-merchant map is sent to /api/agent
  // and whether the merchant review panel can persist corrections.
  const [activeProfileName, setActiveProfileName] = useState<string | null>(null);
  // Merchants newly classified by the most recent question, surfaced for
  // the user to review/correct.
  const [newMerchants, setNewMerchants] = useState<{ key: string; category: string }[]>([]);
  // The fully adapted+categorised canonical CSV from the most recent
  // question's answer — the export panel's data source. Populated from the
  // canonical_data event; the agent loop's own tool calls don't guarantee
  // every row was fetched, so this can't be derived from `steps`.
  const [canonicalCsv, setCanonicalCsv] = useState<string | null>(null);

  // Kept out of React state — only read inside askQuestion, and putting raw CSV
  // text / the confirmed profile in render state would buy nothing here.
  const csvDataRef = useRef<string | null>(null);
  const profileRef = useRef<AdaptProfile | null>(null);
  // Mirrors activeProfileName for synchronous same-tick reads — runRecipe()
  // calls confirmProfile() (which sets activeProfileName via setState, async)
  // immediately followed by askQuestion() in the same callback; askQuestion
  // would otherwise read the previous render's stale closure and silently
  // skip the known-merchant map on the recipe's first question.
  const activeProfileNameRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Prior conversation turns, carried forward so "Ask another question"
  // continues the same conversation instead of restating context from
  // scratch. Cleared on reset() (new file); NOT cleared on askAnother().
  const historyRef = useRef<AgentMessage[]>([]);

  // Already-canonical (or detection failed/skipped) — go straight to asking,
  // showing the browser-parsed preview as-is.
  const goReadyRaw = useCallback((name: string, text: string) => {
    const { columns, rows } = parseCsvText(text);
    profileRef.current = null;
    setProfile(null);
    setCsvInfo({ name, rows: rows.length, columns });
    setPreviewRows(rows.slice(0, 5));
    setStatus("ready");
  }, []);

  const applyCsv = useCallback(
    async (name: string, text: string) => {
      csvDataRef.current = text;
      setFileName(name);

      try {
        const response = await fetch("/api/detect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ csvData: text }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error ?? "Detection failed.");

        // Canonical file (or nothing to map) — skip the confirmation panel.
        if (data.skipped || !data.profile) {
          goReadyRaw(name, text);
          return;
        }

        // Needs adapting — show the editable confirmation panel. `profile`
        // always holds the freshly detected mapping; savedProfileMatch (if
        // any) is just the suggested starting point — the panel decides
        // which one `edited` actually starts from and lets the user pick
        // any other saved profile too.
        const detected = data.profile as AdaptProfile;
        setSavedProfileMatch(findMatchingProfile(detected));
        setProfile(detected);
        setRawPreview(parseFromHeader(text, detected.headerRowIndex));
        setStatus("confirming");
      } catch {
        // Detection unavailable — proceed anyway; the agent route will
        // auto-detect server-side at run time.
        goReadyRaw(name, text);
      }
    },
    [goReadyRaw]
  );

  // The user confirmed (and possibly edited) the column mapping. Lock it in,
  // show the canonical preview in the sidebar, and move on to asking.
  // saveAs, if given, persists this mapping under that name for next time.
  const confirmProfile = useCallback((confirmed: AdaptProfile, saveAs?: string) => {
    const text = csvDataRef.current;
    if (!text) return;

    if (saveAs) {
      persistProfile(saveAs, confirmed);
      activeProfileNameRef.current = saveAs;
      setActiveProfileName(saveAs);
    }
    setSavedProfileMatch(null);

    const raw = parseFromHeader(text, confirmed.headerRowIndex);
    profileRef.current = confirmed;
    setProfile(confirmed);
    setCsvInfo({
      name: fileName,
      rows: countTransactions(confirmed, raw),
      columns: [...CANONICAL_COLUMNS],
    });
    setPreviewRows(canonicalPreview(confirmed, raw, 5));
    setStatus("ready");
  }, [fileName]);

  const uploadCsv = useCallback(
    async (file: File) => {
      if (file.size > MAX_FILE_SIZE) {
        throw new Error("File is too large — max size is 3.5MB.");
      }

      setStatus("uploading");
      try {
        // Previously used file.text(), which always decodes as UTF-8 and
        // doesn't normalise line endings. That silently returned zero rows
        // for real-world Santander Edge Up exports (Windows-1252 + \r-only
        // line endings). decodeCsvFile detects the encoding, strips any
        // BOM, and normalises \r, \r\n and \n to \n. See lib/decode-csv.js
        // for the full bug history.
        const text = await decodeCsvFile(file);
        if (new Blob([JSON.stringify({ csvData: text })]).size > MAX_JSON_BYTES) {
          throw new Error("That file is too large to process. Try exporting a shorter date range.");
        }
        await applyCsv(file.name, text);
      } catch (err) {
        setStatus("idle");
        throw err instanceof Error ? err : new Error("Failed to parse CSV.");
      }
    },
    [applyCsv]
  );

  const loadSample = useCallback(
    async (kind: "clean" | "messy" = "messy") => {
      setStatus("uploading");
      try {
        const response = await fetch(`/api/sample?kind=${kind}`);
        if (!response.ok) throw new Error("Failed to load sample data.");
        const text = await response.text();
        await applyCsv(kind === "clean" ? "transactions.csv" : "sample-messy.csv", text);
      } catch (err) {
        setStatus("idle");
        throw err instanceof Error ? err : new Error("Failed to load sample data.");
      }
    },
    [applyCsv]
  );

  const askQuestion = useCallback((q: string) => {
    const csvData = csvDataRef.current;
    if (!csvData) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setQuestion(q);
    setSteps([]);
    setAnswer(null);
    setStats(null);
    setError(null);
    setNewMerchants([]);
    setStatus("running");

    let toolCalls = 0;
    const startedAt = Date.now();

    (async () => {
      try {
        const response = await fetch("/api/agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            csvData,
            question: q,
            profile: profileRef.current ?? undefined,
            history: historyRef.current,
            knownMerchantMap: activeProfileNameRef.current
              ? getMerchantMap(activeProfileNameRef.current)
              : undefined,
          }),
          signal: controller.signal,
        });

        if (!response.body) throw new Error("No response stream from server.");

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.trim()) continue;
            const event: AgentEvent | MerchantClassificationEvent | CanonicalDataEvent =
              JSON.parse(line);

            if (event.type === "merchant_classification") {
              if (activeProfileNameRef.current && event.newKeys.length > 0) {
                mergeMerchantMap(activeProfileNameRef.current, event.merchantMap);
              }
              if (event.newKeys.length > 0) {
                setNewMerchants(
                  event.newKeys.map((k) => ({ key: k, category: event.merchantMap[k] }))
                );
              }
              continue;
            }

            if (event.type === "canonical_data") {
              setCanonicalCsv(event.csv);
              continue;
            }

            if (event.type === "tool_call") toolCalls += 1;

            if (event.type === "answer") {
              setAnswer(event.text);
              setSteps((prev) => [...prev, event]);
            } else if (event.type === "done") {
              historyRef.current = event.messages;
              setStats({
                turns: event.total_turns,
                toolCalls,
                durationMs: event.duration_ms,
              });
              setStatus("done");
            } else if (event.type === "error") {
              setError(event.message);
              setStatus("error");
            } else {
              setSteps((prev) => [...prev, event]);
            }
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "The agent request failed.");
        setStats((prev) => prev ?? { turns: 0, toolCalls, durationMs: Date.now() - startedAt });
        setStatus("error");
      }
    })();
  }, []);

  const askAnother = useCallback(() => {
    abortRef.current?.abort();
    setSteps([]);
    setAnswer(null);
    setStats(null);
    setError(null);
    setNewMerchants([]);
    setQuestion(null);
    setStatus("ready");
  }, []);

  // Persists a manual reclassification into the active saved profile's
  // merchant map, and updates the review panel's local state to reflect it.
  const overrideMerchant = useCallback(
    (key: string, category: string) => {
      if (!activeProfileName) return;
      setMerchantOverride(activeProfileName, key, category);
      setNewMerchants((prev) => prev.map((m) => (m.key === key ? { ...m, category } : m)));
    },
    [activeProfileName]
  );

  // One-click recipe: skip the confirm panel and QuestionPanel entirely —
  // lock in the matched saved profile, then immediately ask for the P&L.
  const runRecipe = useCallback(() => {
    if (!savedProfileMatch) return;
    confirmProfile(savedProfileMatch.profile, savedProfileMatch.name);
    askQuestion(RECIPE_QUESTION);
  }, [savedProfileMatch, confirmProfile, askQuestion]);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    csvDataRef.current = null;
    profileRef.current = null;
    activeProfileNameRef.current = null;
    historyRef.current = [];
    setProfile(null);
    setRawPreview(null);
    setFileName("");
    setSavedProfileMatch(null);
    setActiveProfileName(null);
    setNewMerchants([]);
    setCanonicalCsv(null);
    setCsvInfo(null);
    setPreviewRows([]);
    setSteps([]);
    setAnswer(null);
    setStats(null);
    setError(null);
    setQuestion(null);
    setStatus("idle");
  }, []);

  return {
    status,
    steps,
    answer,
    stats,
    error,
    question,
    csvInfo,
    previewRows,
    profile,
    rawPreview,
    fileName,
    savedProfileMatch,
    activeProfileName,
    newMerchants,
    canonicalCsv,
    confirmProfile,
    uploadCsv,
    loadSample,
    askQuestion,
    askAnother,
    overrideMerchant,
    runRecipe,
    reset,
  };
}
