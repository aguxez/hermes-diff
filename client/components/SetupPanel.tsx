import { useState } from 'react';
import type { ContractResult, SetupInfo } from '../../src/shared';

export function SetupPanel({ contract, setup, onRecheck }: { contract: ContractResult; setup: SetupInfo; onRecheck: () => void }) {
  const [open, setOpen] = useState(false);
  const setupBlocked = !contract.hermesReachable || !contract.authOk;
  const flowsGated = !contract.messageFlowsEnabled && !setupBlocked;

  if (!setupBlocked && !flowsGated) return null;

  return (
    <div className="panel">
      <div className="setup-banner">
        <div className="icon">⚠️</div>
        <div style={{ flex: 1 }}>
          {setupBlocked ? (
            <>
              <h3>Hermes message flows are blocked</h3>
              <p className="muted" style={{ margin: '4px 0 8px' }}>
                Hermes is unreachable or unauthenticated. Local review (diffs, drafts, threads) still works.
                Ask Hermes and Submit review are disabled until the API server is reachable with a valid key.
              </p>
            </>
          ) : (
            <>
              <h3>Workspace proof missing — links require manual confirmation</h3>
              <p className="muted" style={{ margin: '4px 0 8px' }}>
                Hermes is reachable, but its Sessions API cannot prove which workspace a session works in.
                Linking a session is still possible: you confirm the mapping explicitly and the link is marked{' '}
                <b>user-confirmed (unverified)</b>.
              </p>
            </>
          )}
          <button onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'Show setup details'}</button>
          <button onClick={onRecheck} style={{ marginLeft: 8 }}>Re-check</button>
        </div>
      </div>
      {open && (
        <div style={{ marginTop: 10 }}>
          <div className="check-row" style={{ marginBottom: 6 }}>
            <span className="faint">API server: {setup.apiUrl}</span>
            <span className="faint">key: {setup.keyPresent ? setup.keySource : 'MISSING'}</span>
          </div>
          {contract.checks.map((c) => (
            <div key={c.id} className={`check-row ${c.ok ? 'ok' : 'fail'}`}>
              <span className="mark">{c.ok ? '✓' : '✗'}</span>
              <span>
                <b>{c.label}</b> <span className="muted">{c.detail}</span>
              </span>
            </div>
          ))}
          {contract.gap && (
            <div className="gap-box">
              <div className="title">API gap: {contract.gap.title}</div>
              <p>{contract.gap.description}</p>
              <p>
                <b>Required Hermes API change:</b>
              </p>
              <div className="change">{contract.gap.api_change}</div>
            </div>
          )}
          <div className="cli-code" style={{ marginTop: 10 }}>
            {`# Enable the Hermes API server (separate explicit step):
echo 'API_SERVER_ENABLED=true' >> ~/.hermes/.env
echo 'API_SERVER_KEY=<generated-key>' >> ~/.hermes/.env   # keep CORS disabled
hermes gateway                                        # restart the gateway

# Then start this bridge with the key outside the repository:
API_SERVER_KEY=<generated-key> bun run start -- --repo "$PWD" --host 127.0.0.1 --port 47831

# Or store it in the macOS keychain:
security add-generic-password -s hermes-review -a api-server-key -w <generated-key>`}
          </div>
        </div>
      )}
    </div>
  );
}
