"use client";

/**
 * Settings → Networks (ADR-0072): browse EFS v1 on a chain this build doesn't ship, by adding its
 * RPC URL and deployment record in the browser. Saved in localStorage; adding or removing a network
 * reloads the app so the chain list and contract map pick it up.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { createPublicClient, http } from "viem";
import { loadV1DeployBundle } from "~~/lib/v1deploy/bundle";
import { deployerLensHolds, planForRecord } from "~~/lib/v1deploy/provenance";
import { parseRecord } from "~~/lib/v1deploy/record";
import { type VerifyResult, verifyDeployment } from "~~/lib/v1deploy/verify";
import {
  type CustomNetwork,
  customNetworkFor,
  exportCustomNetwork,
  loadCustomNetworks,
  removeCustomNetwork,
  toViemChain,
  upsertCustomNetwork,
  validateCustomNetwork,
  validateRpcUrl,
} from "~~/utils/efs/customNetworks";

type Check = { state: "checking" } | { state: "done"; result: VerifyResult } | { state: "error"; message: string };

async function checkNetwork(n: CustomNetwork): Promise<VerifyResult> {
  const client = createPublicClient({ chain: toViemChain(n), transport: http(n.rpcUrl, { timeout: 20_000 }) });
  return verifyDeployment(client as any, await loadV1DeployBundle(), n.record);
}

function StatusBadge({ check }: { check?: Check }) {
  if (!check || check.state === "checking") return <span className="badge badge-ghost">Checking…</span>;
  if (check.state === "error") return <span className="badge badge-warning">Can&apos;t reach RPC</span>;
  const r = check.result;
  if (r.immutable) return <span className="badge badge-success">EFS v1 · immutable</span>;
  if (!r.codeOk) return <span className="badge badge-error">Not EFS v1</span>;
  if (r.owners.length > 0) return <span className="badge badge-info">EFS v1 · has owners</span>;
  if (!r.easVerified) return <span className="badge badge-info">EFS v1 · EAS not checked</span>;
  return <span className="badge badge-info">EFS v1 · history not proven</span>;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** One sentence on how far a deployment can be trusted not to change. */
function summary(r: VerifyResult): string {
  if (r.immutable) return "Nobody can change it.";
  if (r.owners.length > 0) return `${r.owners.length} owner role(s) can still change it.`;
  if (!r.easVerified) return "Its EAS isn't one this app deploys, so it can't be checked here.";
  return "Its deploy history isn't fully proven, so hidden settings can't be ruled out.";
}

function CheckDetails({ check }: { check?: Check }) {
  if (!check || check.state === "checking") return null;
  if (check.state === "error") return <p className="text-sm opacity-70">{check.message}</p>;
  const r = check.result;
  if (r.immutable) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer opacity-70">Details</summary>
      <ul className="list-disc ml-5 mt-1 space-y-1">
        {!r.easVerified && r.codeOk && (
          <li>
            EAS and its schema registry aren&apos;t the code this app deploys, so they can&apos;t be checked here.
          </li>
        )}
        {r.provenanceProblems.map(p => (
          <li key={p}>{p}</li>
        ))}
        {r.owners.map(o => (
          <li key={o.label}>
            {o.label}: <code className="break-all">{o.owner}</code>
          </li>
        ))}
        {r.problems.map(p => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </details>
  );
}

export function NetworksPage() {
  const [mounted, setMounted] = useState(false);
  const [networks, setNetworks] = useState<CustomNetwork[]>([]);
  const [checks, setChecks] = useState<Record<number, Check>>({});

  const runCheck = useCallback(async (n: CustomNetwork) => {
    setChecks(c => ({ ...c, [n.chainId]: { state: "checking" } }));
    try {
      const result = await checkNetwork(n);
      setChecks(c => ({ ...c, [n.chainId]: { state: "done", result } }));
    } catch (e) {
      setChecks(c => ({
        ...c,
        [n.chainId]: { state: "error", message: e instanceof Error ? e.message.split("\n")[0] : String(e) },
      }));
    }
  }, []);

  useEffect(() => {
    setMounted(true);
    const list = loadCustomNetworks();
    setNetworks(list);
    list.forEach(n => void runCheck(n));
  }, [runCheck]);

  if (!mounted) return <div className="p-8" aria-busy="true" />;

  return (
    <div className="max-w-3xl mx-auto w-full px-4 py-8 space-y-8">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">Networks</h1>
        <p className="opacity-70 text-sm">
          Browse EFS v1 on another EVM chain. Networks you add are saved in this browser only.
        </p>
      </div>

      {networks.length > 0 && (
        <section className="space-y-3">
          {networks.map(n => (
            <div key={n.chainId} className="card bg-base-100 border border-base-300">
              <div className="card-body p-4 gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-medium">{n.name}</div>
                    <div className="text-xs opacity-60">
                      Chain {n.chainId} · {n.rpcUrl}
                    </div>
                    {n.lenses.length > 0 && (
                      <div className="text-xs opacity-60">
                        Default lens <code className="break-all">{n.lenses[0]}</code>
                      </div>
                    )}
                  </div>
                  <StatusBadge check={checks[n.chainId]} />
                </div>
                <CheckDetails check={checks[n.chainId]} />
                <div className="flex flex-wrap gap-2">
                  <a className="btn btn-sm btn-primary" href={`/#${n.chainId}/`}>
                    Open
                  </a>
                  <button
                    className="btn btn-sm"
                    onClick={() => void navigator.clipboard.writeText(exportCustomNetwork(n))}
                    title="Copy this network's setup to share it"
                  >
                    Copy setup
                  </button>
                  <button className="btn btn-sm" onClick={() => void runCheck(n)}>
                    Check again
                  </button>
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      removeCustomNetwork(n.chainId);
                      window.location.reload();
                    }}
                  >
                    Remove
                  </button>
                </div>
              </div>
            </div>
          ))}
        </section>
      )}

      <AddNetworkForm />

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">No EFS on your chain yet?</h2>
        <p className="text-sm opacity-70">Deploy EFS v1 and its demo content to any EVM chain from this page.</p>
        <Link className="btn btn-sm" href="/networks/deploy">
          Deploy EFS v1
        </Link>
      </section>
    </div>
  );
}

function AddNetworkForm() {
  const [rpcUrl, setRpcUrl] = useState("");
  // The RPC a pasted setup suggests. It is never filled in for the visitor: the check is only as
  // honest as the RPC it reads, so the RPC must be one the visitor chose.
  const [suggestedRpc, setSuggestedRpc] = useState<string>();
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("ETH");
  const [explorer, setExplorer] = useState("");
  const [setup, setSetup] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<{ network: CustomNetwork; result: VerifyResult }>();

  // A pasted setup from "Copy setup" carries the RPC and name too; fill the fields from it.
  const onSetupChange = (text: string) => {
    setSetup(text);
    setPending(undefined);
    try {
      const j = JSON.parse(text);
      if (j && typeof j === "object" && "record" in j) {
        setSuggestedRpc(typeof j.rpcUrl === "string" ? j.rpcUrl : undefined);
        if (typeof j.name === "string" && !name) setName(j.name);
        if (typeof j.currencySymbol === "string") setSymbol(j.currencySymbol);
        if (typeof j.blockExplorerUrl === "string" && !explorer) setExplorer(j.blockExplorerUrl);
      }
    } catch {
      // not JSON yet
    }
  };

  const check = async () => {
    setError(undefined);
    setPending(undefined);
    const rpcError = validateRpcUrl(rpcUrl);
    if (rpcError) return setError(rpcError);
    let json: any;
    try {
      json = JSON.parse(setup);
    } catch {
      return setError("The deployment isn't valid JSON.");
    }
    const recordJson = json && typeof json === "object" && "record" in json ? json.record : json;
    const parsed = parseRecord(recordJson);
    if ("error" in parsed) return setError(parsed.error);
    const v = validateCustomNetwork({
      name,
      rpcUrl,
      currencySymbol: symbol,
      blockExplorerUrl: explorer,
      record: parsed.record,
    });
    if ("error" in v) return setError(v.error);
    setBusy(true);
    try {
      const client = createPublicClient({ transport: http(v.network.rpcUrl, { timeout: 20_000 }) });
      const rpcChain = await client.getChainId();
      if (rpcChain !== v.network.chainId) {
        return setError(`That RPC is chain ${rpcChain}, but the deployment is for chain ${v.network.chainId}.`);
      }
      const result = await checkNetwork(v.network);
      if (!result.codeOk) {
        return setError(
          `These addresses don't run EFS v1 on chain ${rpcChain}: ${result.problems.slice(0, 3).join(" ")}`,
        );
      }
      // The deployer becomes a default lens only if the recorded addresses are its own CREATE
      // addresses: that proves it made them, rather than a setup naming someone to promote.
      let madeByDeployer = false;
      try {
        planForRecord(await loadV1DeployBundle(), v.network.record);
        madeByDeployer = true;
      } catch {
        // a deploy from some other tool: no default lens
      }
      // ...and only when the whole history is proven, through an RPC the visitor entered.
      const lens = madeByDeployer && result.proven && (await deployerLensHolds(client as any, v.network.record));
      setPending({ network: { ...v.network, lenses: lens ? [v.network.record.deployer] : [] }, result });
    } catch (e) {
      setError(`Couldn't read the chain: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Add a network</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="form-control sm:col-span-2">
          <span className="label-text mb-1">RPC URL</span>
          <input
            className="input input-bordered input-sm"
            value={rpcUrl}
            onChange={e => setRpcUrl(e.target.value)}
            placeholder="https://"
            spellCheck={false}
          />
          {suggestedRpc && suggestedRpc !== rpcUrl && (
            <span className="label-text-alt mt-1 opacity-70">
              The setup suggests <code className="break-all">{suggestedRpc}</code>. The check trusts whichever RPC you
              enter, so use one you trust.
            </span>
          )}
        </label>
        <label className="form-control">
          <span className="label-text mb-1">Name</span>
          <input className="input input-bordered input-sm" value={name} onChange={e => setName(e.target.value)} />
        </label>
        <label className="form-control">
          <span className="label-text mb-1">Currency symbol</span>
          <input className="input input-bordered input-sm" value={symbol} onChange={e => setSymbol(e.target.value)} />
        </label>
        <label className="form-control sm:col-span-2">
          <span className="label-text mb-1">Block explorer (optional)</span>
          <input
            className="input input-bordered input-sm"
            value={explorer}
            onChange={e => setExplorer(e.target.value)}
            placeholder="https://"
            spellCheck={false}
          />
        </label>
        <label className="form-control sm:col-span-2">
          <span className="label-text mb-1">Deployment</span>
          <textarea
            className="textarea textarea-bordered font-mono text-xs h-32"
            value={setup}
            onChange={e => onSetupChange(e.target.value)}
            placeholder='Paste the JSON from "Copy setup" or from a deploy'
            spellCheck={false}
          />
        </label>
      </div>
      {error && <p className="text-error text-sm">{error}</p>}
      {pending && (
        <div className="alert">
          <div className="flex-1 text-sm">
            <p>
              Chain {pending.network.chainId} runs EFS v1 at these addresses. {summary(pending.result)}
            </p>
            <p className="opacity-70 mt-1">Checked through {hostOf(pending.network.rpcUrl)}.</p>
            {pending.network.lenses.length > 0 && (
              <p className="opacity-70 mt-1">
                Its deploy key <code className="break-all">{pending.network.record.deployer}</code> becomes a default
                lens on this network.
              </p>
            )}
          </div>
          <button
            className="btn btn-sm btn-primary"
            onClick={() => {
              const existing = customNetworkFor(pending.network.chainId);
              if (
                existing &&
                !window.confirm(`Replace the saved network "${existing.name}" (chain ${existing.chainId})?`)
              )
                return;
              upsertCustomNetwork(pending.network);
              window.location.reload();
            }}
          >
            Save
          </button>
        </div>
      )}
      {!pending && (
        <button className="btn btn-sm" disabled={busy || !rpcUrl || !setup} onClick={() => void check()}>
          {busy ? "Checking…" : "Check"}
        </button>
      )}
    </section>
  );
}
