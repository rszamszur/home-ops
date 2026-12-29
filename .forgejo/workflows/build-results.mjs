const {
  PORTAL,
  FORGEJO_API,
  FORGEJO_REPO,
  FORGEJO_TOKEN,
  EVENT_NAME,
  PR_NUMBER,
  COMMIT_SHA,
  INVOCATION: invocationUuid,
} = process.env;

if (EVENT_NAME !== 'pull_request' || !PR_NUMBER) {
  console.log('Not a pull_request event, skipping comment.');
  process.exit(0);
}

if (!invocationUuid) {
  console.error('::error::INVOCATION is not set; did the Bazel step run?');
  process.exit(1);
}

const QUERY = `
  query($id: UUID!) {
    getBazelInvocation(invocationID: $id) {
      invocationID
      startedAt
      endedAt
      exitCodeCode
      exitCodeName
      bazelVersion
      originalCommandLine
      invocationTargets { totalCount }
      metrics {
        targetMetrics {
          targetsConfigured
          targetsConfiguredNotIncludingAspects
        }
        actionSummary {
          actionsCreated
          actionsExecuted
        }
        timingMetrics {
          wallTimeInMs
          analysisPhaseTimeInMs
          executionPhaseTimeInMs
          criticalPathTimeInMs
        }
      }
    }
  }
`;

async function fetchInvocation(id, { attempts = 10, delayMs = 2000 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const response = await fetch(`${PORTAL}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { id } }),
    });
    if (!response.ok) {
      throw new Error(`GraphQL HTTP ${response.status}: ${await response.text()}`);
    }

    const result = await response.json();
    if (result.errors) {
      const notFound = result.errors.every((e) =>
        /not found/i.test(e.message ?? ''),
      );
      if (!notFound) {
        throw new Error(`GraphQL errors: ${JSON.stringify(result.errors)}`);
      }
    }

    const inv = result.data?.getBazelInvocation ?? null;
    if (inv && inv.exitCodeCode !== null && inv.exitCodeCode !== undefined) {
      return inv;
    }

    if (attempt < attempts) {
      console.log(
        `Invocation ${id} not finalised yet (attempt ${attempt}/${attempts}), retrying in ${delayMs}ms`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return null;
}

let inv;
try {
  inv = await fetchInvocation(invocationUuid);
} catch (err) {
  console.error(`::error::Failed to query ${PORTAL}/graphql: ${err.message}`);
  process.exit(1);
}

if (!inv) {
  console.error(
    `::error::No finalised BES invocation ${invocationUuid} in portal after polling`,
  );
  process.exit(1);
}

const exitCode = inv.exitCodeCode;
const success = exitCode === 0;

const m = inv.metrics;
const tm = m?.timingMetrics;

const fmtSecs = (ms) =>
  ms === null || ms === undefined
    ? undefined
    : ms >= 60000
      ? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`
      : `${(ms / 1000).toFixed(1)}s`;

const elapsed =
  fmtSecs(tm?.wallTimeInMs) ??
  (() => {
    const d =
      inv.startedAt && inv.endedAt
        ? new Date(inv.endedAt) - new Date(inv.startedAt)
        : NaN;
    return Number.isNaN(d) ? undefined : fmtSecs(d);
  })();

const renderCommand = (c) => {
  if (!c) return undefined;
  const opts = (list) =>
    (list || [])
      .filter((o) => o.option && o.value)
      .map((o) => `--${o.option}=${o.value}`)
      .join(' ');
  return [
    c.executable,
    opts(c.startupOptions),
    c.command,
    opts(c.options),
    (c.residual || []).join(' '),
  ]
    .filter(Boolean)
    .join(' ');
};

const body = `
## 🛠️ Build Info
**Status:** ${success ? '✅' : '❌'}
**Exit code:** ${exitCode}${inv.exitCodeName ? ` (${inv.exitCodeName})` : ''}
**Commit SHA:** ${COMMIT_SHA}
⏱ **Time:** ${elapsed} (analysis ${fmtSecs(tm?.analysisPhaseTimeInMs)}, execution ${fmtSecs(tm?.executionPhaseTimeInMs)}, critical path ${fmtSecs(tm?.criticalPathTimeInMs)})
🎯 **Targets:** Built: ${inv?.invocationTargets?.totalCount} · Configured: ${m?.targetMetrics?.targetsConfigured}
⚙️ **Actions:** ${m?.actionSummary?.actionsExecuted} executed / ${m?.actionSummary?.actionsCreated} created
**Bazel version:** ${inv?.bazelVersion ?? 'n/a'}
**Command:** \`${renderCommand(inv?.originalCommandLine)}\`
**Invocation:** ${PORTAL}/bazel-invocations/${invocationUuid}
`;

const commentUrl =
  `${FORGEJO_API}/api/v1/repos/${FORGEJO_REPO}` +
  `/issues/${PR_NUMBER}/comments`;

const res = await fetch(commentUrl, {
  method: 'POST',
  headers: {
    Authorization: `token ${FORGEJO_TOKEN}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ body }),
});

if (!res.ok) {
  console.error(
    `::error::Failed to comment on PR: ${res.status} ${await res.text()}`,
  );
  process.exit(1);
}