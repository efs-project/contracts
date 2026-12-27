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
import { type PublicClient, createPublicClient, formatUnits, getAddress, http, isAddress } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import {
  refundSession,
  runSession,
  sessionChain,
  sessionContext,
  sessionRecord,
  settleSession,
  withKeyLock,
} from "~~/lib/v1deploy/browser";
import { fundingMinimum, fundingQuote, scaledBudgets } from "~~/lib/v1deploy/budget";
import { type V1DeployBundle, loadV1DeployBundle } from "~~/lib/v1deploy/bundle";
import { hasExtraDataFee, knownMainnet } from "~~/lib/v1deploy/chainFacts";
import { DEMO_FILES } from "~~/lib/v1deploy/demo";
import { CANCELLED, DeployStopped, type RunProgress, ownerRoles } from "~~/lib/v1deploy/engine";
import { checkDeployPrice } from "~~/lib/v1deploy/priceCheck";
import type { V1DeploymentRecord } from "~~/lib/v1deploy/record";
import {
  type DeploySession,
  destroySession,
  isCurrentSession,
  listSessions,
  maySaveOver,
  newSession,
  refundFieldFor,
  saveSession,
  savedNetwork,
} from "~~/lib/v1deploy/session";
import { type VerifyResult, verifyDeployment } from "~~/lib/v1deploy/verify";
import {
  RESERVED_CHAIN_IDS,
  customNetworkFor,
  updateDeploymentLenses,
  upsertCustomNetwork,
  validateRpcUrl,
} from "~~/utils/efs/customNetworks";

/** How often a refunded key that is deep enough is looked at, until its day is up. */
const KEPT_KEY_POLL_MS = 180_000;

/** The network's root; when the deployer isn't a default lens there, the link names it, so the
 * demo files show. This link only: nothing is stored. */
function openHref(chainId: number, deployer: string, readback?: VerifyResult): string {
  return readback && readback.defaultLenses.length === 0 ? `/#${chainId}/?lenses=${deployer}` : `/#${chainId}/`;
}

type Phase =
  | { kind: "setup" }
  | { kind: "fund"; session: DeploySession }
  | { kind: "running"; session: DeploySession }
  | { kind: "stopped"; session: DeploySession; message: string; unrecoverable: boolean }
  | { kind: "done"; session: DeploySession; record: V1DeploymentRecord; refunded?: bigint; refundError?: string };

/** An IPFS path gateway serves every site from one origin, so any of them could read a stored key. */
const onPathGateway = () => /^\/ip[fn]s\//.test(window.location.pathname);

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
    if (phase.kind !== "setup" || !bundle || onPathGateway()) return;
    setUnfinished(listSessions());
    // Refunded keys are deleted once their refund has settled (session.ts).
    let live = true;
    const settle = async (s: DeploySession) => {
      // A tab closed between the refund and saving the network leaves the saved record one
      // transaction short; bring it up to date before the key (and its list) goes.
      const saved = customNetworkFor(s.chainId);
      if (s.deployed && saved?.record.deployer === s.address && isCurrentSession(s)) {
        const record = sessionRecord(s, bundle);
        if (JSON.stringify(saved.record.txs) !== JSON.stringify(record.txs)) {
          upsertCustomNetwork({ ...saved, record, lenses: [] });
        }
        if (!s.existingEas && (!saved.lenses.length || saved.record.txs?.length !== record.txs?.length)) {
          const client = createPublicClient({ chain: sessionChain(s), transport: http(s.rpcUrl) });
          void verifyDeployment(client as any, bundle, record)
            .then(result => updateDeploymentLenses(s.rpcUrl, record, result.defaultLenses))
            .catch(() => undefined);
        }
      }
      return settleSession(s);
    };
    void Promise.allSettled(listSessions().map(s => (s.refundedAt ? settle(s) : null))).then(
      () => live && setUnfinished(listSessions()),
    );
    return () => {
      live = false;
    };
  }, [phase.kind, bundle]);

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
          right and sends back what&apos;s left. Return here after a day to check for late deposits and delete the key.
        </p>
      </div>

      {!onPathGateway() && phase.kind === "setup" && unfinished.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-semibold">Unfinished deploys</h2>
          {unfinished.map(s => (
            <div key={s.address} className="flex flex-wrap items-center gap-2 text-sm">
              <span>
                {s.name} (chain {s.chainId}) · key <code>{s.address.slice(0, 10)}…</code>
                {s.refundedAt && " · refunded, kept a day in case more funds arrive"}
              </span>
              <button
                className="btn btn-xs btn-ghost"
                onClick={() => {
                  const ok = window.confirm(
                    `Forget the deploy key ${s.address}? Anything still on it on chain ${s.chainId} is lost unless you copied the key.`,
                  );
                  if (!ok) return;
                  void withKeyLock(s, async () => destroySession(s.address))
                    .catch(e => window.alert(short(e)))
                    .finally(() => setUnfinished(listSessions()));
                }}
              >
                Forget
              </button>
              {!s.refundedAt && (
                <button
                  className="btn btn-xs"
                  onClick={() => {
                    const live = listSessions().find(x => x.address === s.address);
                    if (!live || live.refundedAt) setUnfinished(listSessions());
                    else if (live.deployed && bundle)
                      setPhase({ kind: "done", session: live, record: sessionRecord(live, bundle) });
                    else setPhase({ kind: "fund", session: live });
                  }}
                >
                  Open
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      {onPathGateway() && (
        <div className="alert alert-error text-sm">
          This page is open through an IPFS path gateway, where every site shares one origin and could read the deploy
          key. Open it from its own domain to deploy.
        </div>
      )}
      {!bundle && <p className="text-sm opacity-70">Loading the contracts…</p>}
      {bundle && phase.kind === "setup" && !onPathGateway() && (
        <SetupForm bundle={bundle} onReady={session => setPhase({ kind: "fund", session })} />
      )}
      {bundle && phase.kind !== "setup" && !onPathGateway() && (
        <Run bundle={bundle} phase={phase} setPhase={setPhase} />
      )}
    </div>
  );
}

function SetupForm({ bundle, onReady }: { bundle: V1DeployBundle; onReady: (s: DeploySession) => void }) {
  const { address: connected, chain: walletChain } = useAccount();
  const walletClient = usePublicClient();
  const [rpcUrl, setRpcUrl] = useState("");
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("ETH");
  const [explorer, setExplorer] = useState("");
  const [refundTo, setRefundTo] = useState("");
  const [demo, setDemo] = useState(true);
  const [reuseEas, setReuseEas] = useState(false);
  const [easAddress, setEasAddress] = useState("");
  const [easConfirmed, setEasConfirmed] = useState(false);
  const [mainnet, setMainnet] = useState<{ chainId: number; name: string }>();
  const [mainnetOk, setMainnetOk] = useState(false);
  // A contract wallet (a smart account) often doesn't exist at the same address on another chain.
  const [contractWallet, setContractWallet] = useState<{ address: string; chainId: number; on: string }>();
  const [contractWalletOk, setContractWalletOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // Filled once per connected wallet, so the person can clear it and type another address.
  const filledFor = useRef<string>();
  useEffect(() => {
    // The updater runs later, so it gets the last-filled wallet as it was now.
    const last = filledFor.current;
    setRefundTo(field => refundFieldFor(field, last, connected));
    if (connected) filledFor.current = connected;
  }, [connected]);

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
      const mainnetName = knownMainnet(chainId);
      if (mainnetName && !(mainnetOk && mainnet?.chainId === chainId)) {
        setMainnet({ chainId, name: mainnetName });
        setMainnetOk(false);
        return setError(
          `This RPC is ${mainnetName} (chain ${chainId}), a mainnet. Confirm below to deploy with real funds.`,
        );
      }
      // The connected wallet is a contract on its own chain but there is none at that address here:
      // the refund would go to an address nobody may control on this chain. Say so before the key exists.
      const to = getAddress(refundTo);
      if (connected && to === getAddress(connected) && walletClient && walletChain && walletChain.id !== chainId) {
        const [ownCode, targetCode] = await Promise.all([
          walletClient.getCode({ address: to }).catch(() => undefined),
          client.getCode({ address: to }),
        ]);
        const isContract = (c: string | undefined) => !!c && c !== "0x";
        if (isContract(ownCode) && !isContract(targetCode)) {
          if (!(contractWalletOk && contractWallet?.address === to && contractWallet.chainId === chainId)) {
            setContractWallet({ address: to, chainId, on: walletChain.name });
            setContractWalletOk(false);
            return setError(
              `${to} is a contract wallet on ${walletChain.name} but has no contract on chain ${chainId}. Enter an address you control on this chain, or confirm below.`,
            );
          }
        }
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
      // Priced on this chain before the key exists: a refusal asks for nothing.
      const price = await checkDeployPrice(client, bundle, { chainId, existingEas, blockGasLimit: block.gasLimit });
      if (!price.ok) return setError(price.message);
      const previous = customNetworkFor(chainId);
      if (
        previous &&
        !window.confirm(
          `Replace the saved network "${previous.name}" (chain ${chainId}) when this deployment finishes? Copy its setup first if you need to keep it.`,
        )
      )
        return;
      onReady(
        newSession({
          chainId,
          replaceDeployer: previous?.record.deployer,
          rpcUrl: rpcUrl.trim(),
          name: name.trim() || `Chain ${chainId}`,
          currencySymbol: /^[A-Za-z0-9.]{1,10}$/.test(symbol.trim()) ? symbol.trim() : "ETH",
          blockExplorerUrl: explorer.trim() || undefined,
          existingEas,
          demoContent: demo,
          refundTo: to,
          routerGas: price.routerGas.toString(),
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
      <fieldset className="grid gap-3 sm:grid-cols-2" disabled={busy}>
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
          <span className="label-text-alt mt-1 opacity-70">
            Use an address you control on this chain. It can&apos;t be changed once the key is made.
          </span>
        </label>
      </fieldset>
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
      {mainnet && (
        <label className="label cursor-pointer justify-start gap-2">
          <input
            type="checkbox"
            className="checkbox checkbox-sm"
            checked={mainnetOk}
            onChange={e => setMainnetOk(e.target.checked)}
          />
          <span className="label-text text-sm">
            Deploy to {mainnet.name} with real funds. The contracts can never be changed or removed afterwards.
          </span>
        </label>
      )}
      {contractWallet && isAddress(refundTo) && getAddress(refundTo) === contractWallet.address && (
        <label className="label cursor-pointer justify-start gap-2">
          <input
            type="checkbox"
            className="checkbox checkbox-sm"
            checked={contractWalletOk}
            onChange={e => setContractWalletOk(e.target.checked)}
          />
          <span className="label-text text-sm">
            I control {contractWallet.address} on chain {contractWallet.chainId} too, not only on {contractWallet.on}.
          </span>
        </label>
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
  const { symbol, decimals } = sessionChain(session).nativeCurrency;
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
  const { steps, plan } = useMemo(() => sessionContext(session, bundle, { log: () => {} }), [session, bundle]);
  const [extraFee, setExtraFee] = useState(false);
  const [keyGone, setKeyGone] = useState(false);
  const [readback, setReadback] = useState<VerifyResult>();
  const [readbackError, setReadbackError] = useState<string>();
  const mainnetName = knownMainnet(session.chainId);

  useEffect(() => {
    void hasExtraDataFee(client).then(setExtraFee);
  }, [client]);

  // Balance and gas price, every 5 s while funding or stopped; nothing else needs them.
  const polling = phase.kind === "fund" || phase.kind === "stopped";
  useEffect(() => {
    if (!polling) return;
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
  }, [client, session.address, polling]);

  const budgets = scaledBudgets(session.routerGas === undefined ? undefined : BigInt(session.routerGas));
  const quote = gasPrice !== undefined ? fundingQuote(gasPrice, session.demoContent, budgets) : undefined;
  const minimum = gasPrice !== undefined ? fundingMinimum(gasPrice, session.demoContent, budgets) : undefined;
  const fmt = (v?: bigint) => (v === undefined ? "…" : `${formatUnits(v, decimals)} ${symbol}`);

  // The network is saved as soon as the deploy finishes, then again after the refund: the record
  // lists every transaction the key sent, and the refund is one of them (provenance.ts).
  const [saveError, setSaveError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [keyFunded, setKeyFunded] = useState(false);
  // Leaving the page stops a run after its current step, instead of leaving it running unseen.
  useEffect(
    () => () => {
      cancel.current = true;
    },
    [],
  );
  const saveNetwork = useCallback(
    (record: V1DeploymentRecord) => {
      try {
        if (!maySaveOver(session, customNetworkFor(session.chainId)?.record.deployer)) {
          throw new Error("Another deployment is saved for this chain");
        }
        upsertCustomNetwork({
          chainId: session.chainId,
          name: session.name,
          rpcUrl: session.rpcUrl,
          currencySymbol: session.currencySymbol,
          blockExplorerUrl: session.blockExplorerUrl,
          record,
          lenses: [],
        });
        savedNetwork(session);
        setSaveError(undefined);
      } catch (e) {
        setSaveError(`Couldn't save the network in this browser (${short(e)}). Download the deployment to keep it.`);
      }
    },
    [session],
  );

  const refund = useCallback(
    async (record?: V1DeploymentRecord) => {
      const to = session.refundTo;
      if (!to) return;
      // A deployed key's record must list its refund, whichever view started it.
      if (!record && session.deployed) record = sessionRecord(session, bundle);
      setBusy(true);
      setKeyFunded(false);
      try {
        const { sent, left, refunded } = await withKeyLock(session, () => refundSession(session, bundle, to));
        if (record) saveNetwork(sessionRecord(session, bundle));
        if (!refunded) {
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
        // The key is kept, marked refunded, until the refund has settled; the effect below then deletes it.
        if (record) setPhase({ kind: "done", session, record: sessionRecord(session, bundle), refunded: sent });
        else setPhase({ kind: "setup" });
      } catch (e) {
        if (record) setPhase({ kind: "done", session, record, refundError: short(e) });
        else setPhase({ kind: "stopped", session, message: `The refund failed: ${short(e)}`, unrecoverable: true });
      } finally {
        setBusy(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, bundle, setPhase, symbol, saveNetwork],
  );

  const deploy = useCallback(async () => {
    cancel.current = false;
    setPhase({ kind: "running", session });
    try {
      // Inside the key lock, after its current-session check: a stale tab must not save over a
      // newer copy of this session.
      const record = await withKeyLock(session, async () => {
        // Priced again: the person may come back to a funded key after the chain's prices moved.
        const block = await client.getBlock();
        const price = await checkDeployPrice(client, bundle, {
          chainId: session.chainId,
          existingEas: session.existingEas,
          blockGasLimit: block.gasLimit,
        });
        if (!price.ok) throw new DeployStopped("price", price.message);
        if (session.routerGas !== price.routerGas.toString()) {
          session.routerGas = price.routerGas.toString();
          saveSession(session);
        }
        if (session.txs.length === 0) {
          const [held, nowPrice] = await Promise.all([
            client.getBalance({ address: session.address }),
            client.getGasPrice(),
          ]);
          const need = fundingMinimum(nowPrice, session.demoContent, price.budgets);
          if (held < need) {
            const amount = (v: bigint) => `${formatUnits(v, decimals)} ${symbol}`;
            throw new DeployStopped(
              "price",
              `The deploy now needs at least ${amount(need)} on the key, which holds ${amount(held)}. Nothing was sent. Send the difference, then resume.`,
            );
          }
        }
        return runSession(session, bundle, {
          log: m => setLog(l => [...l.slice(-200), m]),
          isCancelled: () => cancel.current,
          onReceipt: r => setSpent(s => s + r.gasUsed * r.effectiveGasPrice),
          onProgress: p => setProgress(prev => ({ ...prev, [p.stepId]: p.state })),
        });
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
  }, [session, bundle, client, decimals, symbol, setPhase, refund, saveNetwork]);

  const doneRecord = phase.kind === "done" ? phase.record : undefined;
  const refundedNow = phase.kind === "done" && phase.refunded !== undefined && !phase.refundError;

  // Read back every owner role once the deploy is done.
  useEffect(() => {
    setReadback(undefined);
    if (!doneRecord || busy) return;
    let live = true;
    setReadbackError(undefined);
    void verifyDeployment(client as any, bundle, doneRecord)
      .then(r => {
        if (!live) return;
        setReadback(r);
        // The Explorer checks the key's nonces each time it opens the network, so the lens needn't
        // wait for the refund; the refund's save clears it and this readback grants it again.
        updateDeploymentLenses(session.rpcUrl, doneRecord, r.defaultLenses);
      })
      .catch(e => live && setReadbackError(short(e)));
    return () => {
      live = false;
    };
  }, [client, bundle, doneRecord, busy, session]);

  // Delete the refunded key a day after its refund, once that is a few blocks deep (session.ts).
  // Every 5 s until the refund is deep enough, then every few minutes: a tab left open for the day
  // mustn't get its person blocked by a free RPC.
  useEffect(() => {
    if (!refundedNow || keyGone || keyFunded) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const state = await settleSession(session, client as PublicClient).catch(() => "settling" as const);
      if (!live) return;
      if (state === "deleted") return setKeyGone(true);
      if (state === "funded") return setKeyFunded(true);
      timer = setTimeout(tick, state === "kept" ? KEPT_KEY_POLL_MS : 5000);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [refundedNow, keyGone, keyFunded, session, client]);

  if (phase.kind === "done") {
    const json = JSON.stringify(phase.record, null, 2);
    const held = new Map((readback?.owners ?? []).map(o => [o.address, o.owner]));
    const ownersChecked = readback?.codeOk && readback.ownersComplete && !readbackError;
    const shareable = (refundedNow || keyGone) && !keyFunded && !busy;
    return (
      <section className="space-y-3">
        <div className="alert alert-success text-sm">
          EFS v1 is on {session.name}
          {readback?.immutable
            ? ", and nobody can change its contracts."
            : session.existingEas && ownersChecked && readback?.owners.length === 0
              ? ". Its contracts have no owners; the EAS it uses was already there, so this app can't vouch for it."
              : "."}
          {refundedNow &&
            ` ${fmt(phase.refunded)} went back to ${session.refundTo}. ${
              keyGone
                ? "The deploy key is deleted."
                : "Keep this page open or return after a day to check for late deposits and delete the key."
            }`}
        </div>
        {keyFunded && (
          <div className="alert alert-warning text-sm">
            More funds arrived on the deploy key after the refund.
            <button className="btn btn-xs" disabled={busy} onClick={() => void refund(phase.record)}>
              Refund again
            </button>
          </div>
        )}
        {saveError && <div className="alert alert-warning text-sm">{saveError}</div>}
        {!refundedNow && !phase.refundError && (
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void refund(phase.record)}>
            {busy ? "Refunding…" : "Finish refund"}
          </button>
        )}
        {phase.refundError && (
          <div className="alert alert-warning text-sm">
            The refund didn&apos;t go through: {phase.refundError}
            <button className="btn btn-xs" disabled={busy} onClick={() => void refund(phase.record)}>
              Try again
            </button>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {!saveError && !busy && (readback || readbackError) && (
            <a className="btn btn-sm btn-primary" href={openHref(session.chainId, phase.record.deployer, readback)}>
              Open it
            </a>
          )}
          {shareable && (
            <>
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
            </>
          )}
        </div>
        <p className="text-xs opacity-60">
          {shareable
            ? "Share the deployment JSON so others can add this network on their Networks page."
            : "The deployment JSON is ready to share once the refund is done: it lists the refund too."}
        </p>
        <details className="text-sm">
          <summary className="cursor-pointer">
            Owner roles{" "}
            {readbackError
              ? `(couldn't read them: ${readbackError})`
              : readback === undefined
                ? "(reading…)"
                : !ownersChecked
                  ? "· verification incomplete"
                  : readback.owners.length === 0
                    ? "· all 11 renounced"
                    : `· ${readback.owners.length} still held`}
          </summary>
          <ul className="mt-2 space-y-0.5 text-xs">
            {ownerRoles(plan).map(r => (
              <li key={r.id}>
                {r.label}:{" "}
                {held.has(r.address) ? (
                  <code>{held.get(r.address)}</code>
                ) : ownersChecked ? (
                  "none"
                ) : readback || readbackError ? (
                  "unknown"
                ) : (
                  "…"
                )}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs opacity-70">
            With no owners, nobody can upgrade, pause or repair these contracts. A bug found later stays in this deploy;
            the fix is a new deploy on another chain.
          </p>
        </details>
        {!keyGone && <KeyBackup session={session} />}
      </section>
    );
  }

  const running = phase.kind === "running";
  // A resumed deploy needs only what its remaining steps cost; if that runs out, it stops and can
  // resume again after a top-up, so any balance may try.
  const resuming = session.txs.length > 0;
  const funded = balance !== undefined && minimum !== undefined && (resuming ? balance > 0n : balance >= minimum);
  const doneCount = steps.filter(s => progress[s.id] === "done" || progress[s.id] === "skipped").length;

  return (
    <section className="space-y-4">
      {phase.kind === "fund" && (
        <div className="space-y-2">
          {mainnetName && (
            <div className="alert alert-warning text-sm">This is {mainnetName}. The funds you send are real.</div>
          )}
          <p className="text-sm">
            Send at least <strong>{fmt(quote)}</strong> to the deploy key, on {session.name} (chain {session.chainId})
            only. That is this chain&apos;s own estimate with room for fee swings; anything not spent comes back to{" "}
            <code className="break-all">{session.refundTo}</code>.
            {extraFee &&
              " This chain also charges a data fee that the quote leaves out, so send a little more; a small part of it may stay on the key."}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="break-all text-sm bg-base-200 px-2 py-1 rounded">{session.address}</code>
            <button className="btn btn-xs" onClick={() => void navigator.clipboard.writeText(session.address)}>
              Copy
            </button>
          </div>
          <p className="text-sm opacity-70">Balance: {fmt(balance)}</p>
          <details className="text-sm">
            <summary className="cursor-pointer">What this deploys</summary>
            <ul className="mt-2 space-y-0.5 text-xs">
              {plan.creations.map(c => (
                <li key={c.id}>
                  {c.label} · <code>{c.address}</code>
                </li>
              ))}
              <li>10 schemas, the root folders, then every owner role renounced (11)</li>
              {session.demoContent &&
                DEMO_FILES.map(f => (
                  <li key={f.name}>
                    Demo file /{f.folder}/{f.name}
                  </li>
                ))}
            </ul>
            <p className="mt-2 text-xs opacity-70">
              Once it&apos;s done nobody, you included, can upgrade, pause or repair these contracts.
            </p>
          </details>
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
        {phase.kind === "fund" && session.retired && (
          <p className="text-sm w-full">This key was refunded before its deploy finished, so it can only refund.</p>
        )}
        {phase.kind === "fund" && !session.retired && (
          <button className="btn btn-sm btn-primary" disabled={!funded || busy} onClick={() => void deploy()}>
            {!funded ? "Waiting for funds…" : session.txs.length > 0 ? "Resume" : "Deploy"}
          </button>
        )}
        {running && (
          <button className="btn btn-sm" onClick={() => (cancel.current = true)}>
            Stop after this step
          </button>
        )}
        {phase.kind === "stopped" && !phase.unrecoverable && (
          <button className="btn btn-sm btn-primary" disabled={busy || session.retired} onClick={() => void deploy()}>
            Resume
          </button>
        )}
        {(phase.kind === "fund" || phase.kind === "stopped") && (
          <button
            className="btn btn-sm"
            disabled={(!balance && !session.retired) || busy}
            onClick={() => {
              const midDeploy = session.txs.length > 0 && !session.deployed && !session.retired;
              if (
                midDeploy &&
                !window.confirm("Refunding now ends this deploy: the key can't finish it afterwards. Refund anyway?")
              )
                return;
              void refund();
            }}
          >
            Refund
          </button>
        )}
        {(phase.kind === "fund" || phase.kind === "stopped") && (
          <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setPhase({ kind: "setup" })}>
            Back
          </button>
        )}
      </div>

      <KeyBackup session={session} />
    </section>
  );
}

function KeyBackup({ session }: { session: DeploySession }) {
  return (
    <details className="text-xs opacity-70">
      <summary className="cursor-pointer">Key backup</summary>
      <p className="mt-1">
        Return to this page a day after the refund to check for late deposits and delete the key. If you clear this
        site&apos;s data first, any funds on it are lost unless you saved it.
      </p>
      <button className="btn btn-xs mt-1" onClick={() => void navigator.clipboard.writeText(session.privateKey)}>
        Copy the private key
      </button>
    </details>
  );
}
