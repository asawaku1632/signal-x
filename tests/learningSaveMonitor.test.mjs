import assert from "node:assert/strict";
import test from "node:test";
import { classifyLearningSave, describeRecovery } from "../app/lib/learning/learningSaveMonitor.ts";

const nowMs = Date.parse("2026-10-15T12:00:00.000Z");
const runId = "test-save-daily-run";

function log(status, secondsAgo, details = {}) {
  return {
    status,
    createdAt: new Date(nowMs - secondsAgo * 1000).toISOString(),
    details: { runId, ...details },
  };
}

test("a saved stock snapshot followed by stalled enrichment is not reported as a DB failure", () => {
  const result = classifyLearningSave({
    savedCount: 953,
    logs: [
      log("SAVE_SUCCESS", 480, { stage: "SNAPSHOT_SAVED", savedCount: 953 }),
      log("STARTED", 600),
    ],
    nowMs,
  });
  assert.equal(result.classification, "POST_SAVE_FAILED");
});

test("a recently saved snapshot still inside the grace window remains running", () => {
  const result = classifyLearningSave({
    savedCount: 953,
    logs: [log("SAVE_SUCCESS", 100), log("STARTED", 150)],
    nowMs,
  });
  assert.equal(result.classification, "RUNNING");
});

test("a finished run with a saved snapshot is normal", () => {
  const result = classifyLearningSave({
    savedCount: 953,
    logs: [
      log("COMPLETED", 100),
      log("SAVE_SUCCESS", 170),
      log("STARTED", 250, { delaySeconds: 0 }),
    ],
    nowMs,
  });
  assert.equal(result.classification, "NORMAL");
});

test("a scan failure is still treated as a scan failure", () => {
  const result = classifyLearningSave({
    savedCount: 0,
    logs: [
      log("ERROR", 480, { stage: "scan" }),
      log("STARTED", 500),
    ],
    nowMs,
  });
  assert.equal(result.classification, "SCAN_FAILED");
});

test("an unsaved and stalled run is still treated as a stalled cron", () => {
  const result = classifyLearningSave({
    savedCount: 0,
    logs: [log("STARTED", 600)],
    nowMs,
  });
  assert.equal(result.classification, "CRON_STALLED");
});

const proof = {
  stage:"SNAPSHOT_SAVED", recovery:{state:"CAPTURED", hash:"f".repeat(64)},
  savedCount:952, fetchedCount:952, conflictCount:0,
};
const started = log("STARTED",310);
const error = log("ERROR",280,{stage:"related-learning-save",relatedCommitted:false});
const saved = log("SAVE_SUCCESS",300,proof);
function describe(logs, savedCount = 952) {
  return describeRecovery(logs, savedCount, classifyLearningSave({savedCount,logs,nowMs}));
}

test("eligible failure and a stalled receipt become candidates only after the grace period", () => {
  assert.equal(describe([error,saved,started]).state,"CHECK_ORIGINAL");
  assert.equal(describe([saved,started]).state,"RUNNING");
  assert.equal(describe([log("SAVE_SUCCESS",301,proof),started]).state,"CHECK_ORIGINAL");
  assert.equal(describe([error,saved,started],0).state,"NO_DAILY");
});

test("a verified completion and an explicit partial save block automatic replacement", () => {
  const partial = log("ERROR",10,{stage:"related-learning-save",relatedCommitted:true,
    processedCount:951,failureReason:"PARTIAL_CHANGE_QUARANTINE"});
  const result = describe([partial,saved,started]);
  assert.equal(result.state,"PARTIAL");
  assert.equal(result.excluded,1);
  const done = log("COMPLETED",10,{stage:"COMPLETED",relatedCommitted:true,savedCount:952});
  assert.equal(describe([done,saved,started]).state,"COMPLETE");
  assert.equal(describe([done,saved,started],951).state,"UNVERIFIED");
  assert.equal(describe([error,done,saved,started]).state,"UNVERIFIED");
});

test("a duplicate or mismatched original receipt cannot authorize a retry", () => {
  for (const change of [{conflictCount:1}, {fetchedCount:951}, {savedCount:951},
    {stage:"unknown"}, {recovery:{state:"UNAVAILABLE"}}, {recovery:{state:"CAPTURED",hash:"invalid"}}]) {
    assert.equal(describe([error,log("SAVE_SUCCESS",300,{...proof,...change}),started]).state,"UNVERIFIED");
  }
  assert.equal(describe([error,saved,saved,started]).state,"UNVERIFIED");
  assert.equal(describe([error,started]).state,"UNVERIFIED");
});

test("a scheduled attempt cannot loop, but a certified recovery can close the incident", () => {
  const attempt = log("STARTED",15,{runId:"new",automaticRecovery:true});
  const stopped = log("ERROR",10,{runId:"new",stage:"related-learning-save"});
  const complete = log("COMPLETED",10,{runId:"new",stage:"COMPLETED",relatedCommitted:true,
    savedCount:952,recoveredFromOriginal:true});
  assert.equal(describe([stopped,attempt,error,saved,started]).state,"RETRY_UNCONFIRMED");
  const result = describe([complete,attempt,error,saved,started]);
  assert.equal(result.state,"RESTORED");
  assert.equal(result.originalRunId,runId);
  assert.equal(result.attempted,true);
});
