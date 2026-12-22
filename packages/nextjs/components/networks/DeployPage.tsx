"use client";

/**
 * Deploy EFS v1 to any EVM chain from the browser (ADR-0072).
 *
 * The page makes a throwaway key, asks the visitor to send it the gas money, then that key runs
 * the whole deploy (about 60 transactions, no wallet prompts), writes the demo content, renounces
 * every owner, sends what is left back, and is deleted.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { createPublicClient, formatUnits, getAddress, http, isAddress } from "viem";
import { useAccount } from "wagmi";
import { refundSession, runSession, sessionChain, sessionContext, sessionRecord } from "~~/lib/v1deploy/browser";
import {
  V1_DEMO_CONTENT_GAS_BUDGET,
  V1_DEPLOY_GAS_BUDGET,
  V1_DEPLOY_MAX_TX_GAS,
  fundingQuote,
} from "~~/lib/v1deploy/budget";
import { type V1DeployBundle, loadV1DeployBundle } from "~~/lib/v1deploy/bundle";
import { CANCELLED, DeployStopped, type RunProgress } from "~~/lib/v1deploy/engine";
import type { V1DeploymentRecord } from "~~/lib/v1deploy/record";
import { type DeploySession, destroySession, listSessions, newSession, saveSession } from "~~/lib/v1deploy/session";
import { RESERVED_CHAIN_IDS, upsertCustomNetwork, validateRpcUrl } from "~~/utils/efs/customNetworks";

type Phase =
  | { kind: "setup" }
  | { kind: "fund"; session: DeploySession }
  | { kind: "running"; session: DeploySession }
  | { kind: "stopped"; session: DeploySession; message: string; unrecoverable: boolean }
  | { kind: "done"; session: DeploySession; record: V1DeploymentRecord; refunded?: bigint; refundError?: string };

const short = (e: unknown) =>
  (e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message) : String(e)).split("\n")[0];

export function DeployPage() {
  const [mounted, setMounted] = useState(false);
  const [bundle, setBundle] = useState<V1DeployBundle>();
  const [phase, setPhase] = useState<Phase>({ kind: "setup" });
  const [unfinished, setUnfinished] = useState<DeploySession[]>([]);

  useEffect(() => {
    setMounted(true);
    void loadV1DeployBundle().then(setBundle);
  }, []);
  // Reread the stored keys every time the page comes back to setup: one may have been refunded and
  // deleted (here or in another tab) since the list was last read.
  useEffect(() => {
    if (phase.kind === "setup") setUnfinished(listSessions());
  }, [phase.kind]);

  if (!mounted) return <div className="p-8" aria-busy="true" />;

  return (
    <div className="max-w-3xl mx-auto w-full px-4 py-8 space-y-6">
      <div className="space-y-1">
        <Link href="/networks" className="text-sm opacity-70 hover:opacity-100">
          ← Networks
        </Link>
        <h1 className="text-2xl font-semibold">Deploy EFS v1</h1>
        <p className="opacity-70 text-sm">
          Deploys the v1 contracts and demo content to any EVM chain. A one-time key does the work, gives up every admin
          right, sends back what&apos;s left and is deleted.
        </p>
      </div>

      {phase.kind === "setup" && unfinished.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-semibold">Unfinished deploys</h2>
          {unfinished.map(s => (
            <div key={s.address} className="flex flex-wrap items-center gap-2 text-sm">
              <span>
                {s.name} (chain {s.chainId}) · key <code>{s.address.slice(0, 10)}…</code>
              </span>
              <button
                className="btn btn-xs"
                onClick={() => {
                  const live = listSessions().find(x => x.address === s.address);
                  if (live) setPhase({ kind: "fund", session: live });
                  else setUnfinished(listSessions());
                }}
              >
                Open
              </button>
            </div>
          ))}
        </section>
      )}

      {!bundle && <p className="text-sm opacity-70">Loading the contracts…</p>}
      {bundle && phase.kind === "setup" && <SetupForm onReady={session => setPhase({ kind: "fund", session })} />}
      {bundle && phase.kind !== "setup" && <Run bundle={bundle} phase={phase} setPhase={setPhase} />}
    </div>
  );
}

function SetupForm({ onReady }: { onReady: (s: DeploySession) => void }) {
  const { address: connected } = useAccount();
  const [rpcUrl, setRpcUrl] = useState("");
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("ETH");
  const [explorer, setExplorer] = useState("");
  const [refundTo, setRefundTo] = useState("");
  const [demo, setDemo] = useState(true);
  const [reuseEas, setReuseEas] = useState(false);
  const [easAddress, setEasAddress] = useState("");
  const [easConfirmed, setEasConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (connected && !refundTo) setRefundTo(connected);
  }, [connected, refundTo]);

  const start = async () => {
    setError(undefined);
    const rpcError = validateRpcUrl(rpcUrl);
    if (rpcError) return setError(rpcError);
    if (!isAddress(refundTo)) return setError("Enter the address that gets the leftover funds back.");
    setBusy(true);
    try {
      const client = createPublicClient({ transport: http(rpcUrl.trim(), { timeout: 20_000 }) });
      const [chainId, block] = await Promise.all([client.getChainId(), client.getBlock()]);
      if (RESERVED_CHAIN_IDS.has(chainId)) {
        return setError(`Chain ${chainId} is one this app already serves; deploy to another chain.`);
      }
      if (block.gasLimit < V1_DEPLOY_MAX_TX_GAS) {
        return setError(
          `This chain's blocks hold ${block.gasLimit.toLocaleString()} gas; the largest deploy step needs ${V1_DEPLOY_MAX_TX_GAS.toLocaleString()}.`,
        );
      }
      let existingEas: DeploySession["existingEas"];
      if (reuseEas) {
        if (!isAddress(easAddress)) return setError("Enter the chain's EAS address.");
        if (!easConfirmed) return setError("Confirm you trust that EAS.");
        const code = await client.getCode({ address: easAddress });
        if (!code || code === "0x") return setError(`There is no contract at ${easAddress} on chain ${chainId}.`);
        const schemaRegistry = (await client.readContract({
          address: easAddress,
          abi: [
            {
              type: "function",
              name: "getSchemaRegistry",
              stateMutability: "view",
              inputs: [],
              outputs: [{ type: "address" }],
            },
          ],
          functionName: "getSchemaRegistry",
        })) as `0x${string}`;
        existingEas = { eas: getAddress(easAddress), schemaRegistry: getAddress(schemaRegistry) };
      }
      onReady(
        newSession({
          chainId,
          rpcUrl: rpcUrl.trim(),
          name: name.trim() || `Chain ${chainId}`,
          currencySymbol: /^[A-Za-z0-9.]{1,10}$/.test(symbol.trim()) ? symbol.trim() : "ETH",
          blockExplorerUrl: explorer.trim() || undefined,
          existingEas,
          demoContent: demo,
          refundTo: getAddress(refundTo),
        }),
      );
    } catch (e) {
      setError(`Couldn't read the chain: ${short(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3">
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
          <span className="label-text mb-1">Send leftover funds back to</span>
          <input
            className="input input-bordered input-sm font-mono"
            value={refundTo}
            onChange={e => setRefundTo(e.target.value)}
            placeholder="0x…"
            spellCheck={false}
          />
        </label>
      </div>
      <label className="label cursor-pointer justify-start gap-2">
        <input
          type="checkbox"
          className="checkbox checkbox-sm"
          checked={demo}
          onChange={e => setDemo(e.target.checked)}
        />
        <span className="label-text">Add demo content</span>
      </label>
      <label className="label cursor-pointer justify-start gap-2">
        <input
          type="checkbox"
          className="checkbox checkbox-sm"
          checked={reuseEas}
          onChange={e => setReuseEas(e.target.checked)}
        />
        <span className="label-text">Use an EAS already on this chain</span>
      </label>
      {reuseEas && (
        <div className="space-y-2 pl-6">
          <input
            className="input input-bordered input-sm w-full font-mono"
            value={easAddress}
            onChange={e => setEasAddress(e.target.value)}
            placeholder="EAS address 0x…"
            spellCheck={false}
          />
          <label className="label cursor-pointer justify-start gap-2">
            <input
              type="checkbox"
              className="checkbox checkbox-sm"
              checked={easConfirmed}
              onChange={e => setEasConfirmed(e.target.checked)}
            />
            <span className="label-text text-sm">
              I trust this EAS. This app can only check EAS code it deploys itself, so this deploy won&apos;t get the
              immutable badge.
            </span>
          </label>
        </div>
      )}
      {error && <p className="text-error text-sm">{error}</p>}
      <button className="btn btn-sm btn-primary" disabled={busy || !rpcUrl} onClick={() => void start()}>
        {busy ? "Checking the chain…" : "Create the deploy key"}
      </button>
    </section>
  );
}

function Run({
  bundle,
  phase,
  setPhase,
}: {
  bundle: V1DeployBundle;
  phase: Exclude<Phase, { kind: "setup" }>;
  setPhase: (p: Phase) => void;
}) {
  const session = phase.session;
  const symbol = session.currencySymbol;
  const [balance, setBalance] = useState<bigint>();
  const [gasPrice, setGasPrice] = useState<bigint>();
  const [progress, setProgress] = useState<Record<string, RunProgress["state"]>>({});
  const [log, setLog] = useState<string[]>([]);
  const [spent, setSpent] = useState(0n);
  const cancel = useRef(false);

  const client = useMemo(
    () => createPublicClient({ chain: sessionChain(session), transport: http(session.rpcUrl, { timeout: 20_000 }) }),
    [session],
  );
  const steps = useMemo(() => sessionContext(session, bundle, { log: () => {} }).steps, [session, bundle]);

  // Balance and gas price, every 5 s while funding.
  useEffect(() => {
    let live = true;
    const tick = async () => {
      try {
        const [b, g] = await Promise.all([client.getBalance({ address: session.address }), client.getGasPrice()]);
        if (live) {
          setBalance(b);
          setGasPrice(g);
        }
      } catch {
        // keep the last values; the RPC may be briefly unreachable
      }
    };
    void tick();
    const id = setInterval(tick, 5000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [client, session.address]);

  const quote = gasPrice !== undefined ? fundingQuote(gasPrice, session.demoContent) : undefined;
  const minimum =
    gasPrice !== undefined
      ? ((V1_DEPLOY_GAS_BUDGET + (session.demoContent ? V1_DEMO_CONTENT_GAS_BUDGET : 0n)) * gasPrice * 11n) / 10n
      : undefined;
  const fmt = (v?: bigint) =>
    v === undefined
      ? "…"
      : `${Number(formatUnits(v, 18)).toLocaleString(undefined, { maximumFractionDigits: 6 })} ${symbol}`;

  // The network is saved as soon as the deploy finishes, then again after the refund: the record
  // lists every transaction the key sent, and the refund is one of them (provenance.ts).
  const saveNetwork = useCallback(
    (record: V1DeploymentRecord) =>
      upsertCustomNetwork({
        chainId: session.chainId,
        name: session.name,
        rpcUrl: session.rpcUrl,
        currencySymbol: session.currencySymbol,
        blockExplorerUrl: session.blockExplorerUrl,
        record,
        lenses: [record.deployer],
      }),
    [session],
  );

  const refund = useCallback(
    async (record?: V1DeploymentRecord) => {
      if (!session.refundTo) return;
      try {
        const { sent, left } = await refundSession(session, bundle, session.refundTo);
        if (left !== 0n) {
          // Keep the key: deleting it now would lose what is still on it.
          const message = `${fmt(left)} is still on the deploy key (too little to cover the fee, or the fee rose). Try again later, or copy the key below.`;
          if (record)
            setPhase({
              kind: "done",
              session,
              record: sessionRecord(session, bundle),
              refunded: sent,
              refundError: message,
            });
          else setPhase({ kind: "stopped", session, message, unrecoverable: true });
          return;
        }
        if (record) saveNetwork(sessionRecord(session, bundle));
        destroySession(session.address);
        if (record) setPhase({ kind: "done", session, record: sessionRecord(session, bundle), refunded: sent });
        else setPhase({ kind: "setup" });
      } catch (e) {
        if (record) setPhase({ kind: "done", session, record, refundError: short(e) });
        else setPhase({ kind: "stopped", session, message: `The refund failed: ${short(e)}`, unrecoverable: true });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, bundle, setPhase, symbol, saveNetwork],
  );

  const deploy = useCallback(async () => {
    cancel.current = false;
    setPhase({ kind: "running", session });
    try {
      const record = await runSession(session, bundle, {
        log: m => setLog(l => [...l.slice(-200), m]),
        isCancelled: () => cancel.current,
        onReceipt: r => setSpent(s => s + r.gasUsed * r.effectiveGasPrice),
        onProgress: p => setProgress(prev => ({ ...prev, [p.stepId]: p.state })),
      });
      saveNetwork(record);
      setPhase({ kind: "done", session, record });
      await refund(record);
    } catch (e) {
      if (e instanceof Error && e.message === CANCELLED) {
        setPhase({
          kind: "stopped",
          session,
          message: "Stopped. Resume to carry on where it left off.",
          unrecoverable: false,
        });
      } else if (e instanceof DeployStopped) {
        setPhase({ kind: "stopped", session, message: e.message, unrecoverable: e.unrecoverable });
      } else {
        setPhase({ kind: "stopped", session, message: short(e), unrecoverable: false });
      }
    }
  }, [session, bundle, setPhase, refund, saveNetwork]);

  if (phase.kind === "done") {
    const json = JSON.stringify(phase.record, null, 2);
    return (
      <section className="space-y-3">
        <div className="alert alert-success text-sm">
          EFS v1 is on {session.name}
          {session.existingEas
            ? ". Its contracts have no owners; the EAS it uses was already there, so this app can't vouch for it."
            : ", and nobody can change it."}
          {phase.refunded !== undefined &&
            !phase.refundError &&
            ` ${fmt(phase.refunded)} went back to ${session.refundTo}, and the deploy key is deleted.`}
        </div>
        {phase.refundError && (
          <div className="alert alert-warning text-sm">
            The refund didn&apos;t go through: {phase.refundError}
            <button className="btn btn-xs" onClick={() => void refund(phase.record)}>
              Try again
            </button>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <a className="btn btn-sm btn-primary" href={`/#${session.chainId}/`}>
            Open it
          </a>
          <button className="btn btn-sm" onClick={() => void navigator.clipboard.writeText(json)}>
            Copy deployment
          </button>
          <a
            className="btn btn-sm"
            download={`efs-v1-${session.chainId}.json`}
            href={`data:application/json,${encodeURIComponent(json)}`}
          >
            Download
          </a>
        </div>
        <p className="text-xs opacity-60">
          Share the deployment JSON so others can add this network on their Networks page.
        </p>
      </section>
    );
  }

  const running = phase.kind === "running";
  const funded = balance !== undefined && minimum !== undefined && balance >= minimum;
  const doneCount = steps.filter(s => progress[s.id] === "done" || progress[s.id] === "skipped").length;

  return (
    <section className="space-y-4">
      {phase.kind === "fund" && (
        <div className="space-y-2">
          <p className="text-sm">
            Send at least <strong>{fmt(quote)}</strong> to the deploy key on {session.name} (chain {session.chainId}).
            Anything not spent comes back to <code className="break-all">{session.refundTo}</code>.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="break-all text-sm bg-base-200 px-2 py-1 rounded">{session.address}</code>
            <button className="btn btn-xs" onClick={() => void navigator.clipboard.writeText(session.address)}>
              Copy
            </button>
          </div>
          <p className="text-sm opacity-70">Balance: {fmt(balance)}</p>
        </div>
      )}

      {phase.kind === "stopped" && (
        <div className={`alert text-sm ${phase.unrecoverable ? "alert-error" : "alert-warning"}`}>{phase.message}</div>
      )}

      {(running || phase.kind === "stopped" || doneCount > 0) && (
        <div className="space-y-1">
          <progress className="progress w-full" value={doneCount} max={steps.length} />
          <p className="text-xs opacity-70">
            {doneCount} of {steps.length} steps · spent {fmt(spent)}
          </p>
          {log.length > 0 && <p className="text-xs opacity-60 truncate">{log[log.length - 1]}</p>}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {phase.kind === "fund" && (
          <button className="btn btn-sm btn-primary" disabled={!funded} onClick={() => void deploy()}>
            {!funded ? "Waiting for funds…" : session.txs.length > 0 ? "Resume" : "Deploy"}
          </button>
        )}
        {running && (
          <button className="btn btn-sm" onClick={() => (cancel.current = true)}>
            Stop after this step
          </button>
        )}
        {phase.kind === "stopped" && !phase.unrecoverable && (
          <button className="btn btn-sm btn-primary" onClick={() => void deploy()}>
            Resume
          </button>
        )}
        {(phase.kind === "fund" || phase.kind === "stopped") && (
          <button className="btn btn-sm" disabled={!balance} onClick={() => void refund()}>
            Refund and delete the key
          </button>
        )}
        {(phase.kind === "fund" || phase.kind === "stopped") && (
          <button
            className="btn btn-sm btn-ghost"
            onClick={() => {
              saveSession(session);
              setPhase({ kind: "setup" });
            }}
          >
            Back
          </button>
        )}
      </div>

      <details className="text-xs opacity-70">
        <summary className="cursor-pointer">Key backup</summary>
        <p className="mt-1">
          The key is kept in this browser until the refund. If you clear this site&apos;s data first, any funds on it
          are lost unless you saved it.
        </p>
        <button className="btn btn-xs mt-1" onClick={() => void navigator.clipboard.writeText(session.privateKey)}>
          Copy the private key
        </button>
      </details>
    </section>
  );
}
