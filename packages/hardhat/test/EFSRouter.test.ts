import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { ethers } from "hardhat";
import { setCode } from "@nomicfoundation/hardhat-network-helpers";
import { Signer, ZeroAddress, ZeroHash } from "ethers";
import { deployIndexerProxy } from "./helpers/deployIndexerProxy";
import { deployResolverProxy } from "./helpers/deployResolverProxy";

const ZERO_BYTES32 = ZeroHash;
const NO_EXPIRATION = 0n;

describe("EFSRouter Web3 Capabilities", function () {
  let indexer: any;
  let edgeResolver: any;
  let mirrorResolver: any;
  let eas: any;
  let registry: any;
  let router: any;
  let owner: Signer;
  let _user1: Signer;
  let _user2: Signer;

  let anchorSchemaUID: string;
  let dataSchemaUID: string;
  let propertySchemaUID: string;
  let pinSchemaUID: string;
  let tagSchemaUID: string;
  let mirrorSchemaUID: string;

  let rootUID: string;
  let ideasUID: string;
  let ownerAddr: string;
  let onchainTransportUID: string;
  let ipfsTransportUID: string;
  let arweaveTransportUID: string;
  let httpsTransportUID: string;
  let magnetTransportUID: string;
  let s3TransportUID: string;
  let ftpTransportUID: string;

  // Per-test active-edge index. Routes file placements / PROPERTY bindings (PIN, cardinality 1)
  // separately from descriptive labels (TAG, cardinality N). The router exercises both reads.
  // Key: `${target}|${definition}|${attester}` → live attestation UID.
  let activePinIndex: Map<string, string>;
  let activeTagIndex: Map<string, string>;

  const enc = new ethers.AbiCoder();
  const DEFAULT_TAG_WEIGHT = 1n;

  const getUID = (receipt: any): string => {
    for (const log of receipt.logs) {
      try {
        const parsed = eas.interface.parseLog(log);
        if (parsed?.name === "Attested") return parsed.args.uid;
      } catch {}
    }
    throw new Error("No Attested event found");
  };

  beforeEach(async function () {
    [owner, _user1, _user2] = await ethers.getSigners();
    ownerAddr = await owner.getAddress();

    activePinIndex = new Map();
    activeTagIndex = new Map();

    // Deploy EAS infrastructure
    const RegistryFactory = await ethers.getContractFactory("SchemaRegistry");
    registry = await RegistryFactory.deploy();
    await registry.waitForDeployment();

    const EASFactory = await ethers.getContractFactory("EAS");
    eas = await EASFactory.deploy(await registry.getAddress());
    await eas.waitForDeployment();

    // Nonce prediction (EdgeResolver, MirrorResolver, and EFSIndexer are all proxy-ified, ADR-0048):
    //   currentNonce+0:  EdgeResolver implementation
    //   currentNonce+1:  EdgeResolver proxy (the resolver baked into the PIN/TAG schema UIDs)
    //   currentNonce+2:  MirrorResolver implementation
    //   currentNonce+3:  MirrorResolver proxy (the resolver baked into the MIRROR schema UID)
    //   currentNonce+4..9: 6 schema registrations (anchor, property, data, PIN, TAG, mirror)
    //   currentNonce+10: EFSIndexer implementation
    //   currentNonce+11: EFSIndexer proxy (the resolver baked into the EFS schema UIDs)
    const currentNonce = await ethers.provider.getTransactionCount(ownerAddr);
    // EdgeResolver PROXY is the resolver (ADR-0048): impl = +0, proxy = +1. See deployResolverProxy().
    const futureEdgeResolverAddr = ethers.getCreateAddress({ from: ownerAddr, nonce: currentNonce + 1 });
    // MirrorResolver PROXY is the resolver (ADR-0048): impl = +2, proxy = +3.
    const futureMirrorResolverAddr = ethers.getCreateAddress({ from: ownerAddr, nonce: currentNonce + 3 });
    // EFSIndexer PROXY is the resolver (ADR-0048): impl = +10, proxy = +11. See deployIndexerProxy().
    const futureIndexerAddr = ethers.getCreateAddress({ from: ownerAddr, nonce: currentNonce + 11 });

    // Pre-compute schema UIDs
    anchorSchemaUID = ethers.solidityPackedKeccak256(
      ["string", "address", "bool"],
      ["string name, bytes32 forSchema", futureIndexerAddr, false],
    );
    // PROPERTY is non-revocable interned content (ADR-0052) — matches deploy-lib/schemas.ts + golden vector.
    propertySchemaUID = ethers.solidityPackedKeccak256(
      ["string", "address", "bool"],
      ["string value", futureIndexerAddr, false],
    );
    // DATA is an empty schema — pure identity (ADR-0049).
    dataSchemaUID = ethers.solidityPackedKeccak256(["string", "address", "bool"], ["", futureIndexerAddr, false]);
    pinSchemaUID = ethers.solidityPackedKeccak256(
      ["string", "address", "bool"],
      ["bytes32 definition", futureEdgeResolverAddr, true],
    );
    tagSchemaUID = ethers.solidityPackedKeccak256(
      ["string", "address", "bool"],
      ["bytes32 definition, int256 weight", futureEdgeResolverAddr, true],
    );
    mirrorSchemaUID = ethers.solidityPackedKeccak256(
      ["string", "address", "bool"],
      ["bytes32 transportDefinition, string uri", futureMirrorResolverAddr, true],
    );

    // Deploy EdgeResolver behind a proxy (ADR-0048): impl + proxy, initialize() sets the PIN/TAG
    // schema UIDs + partner refs. The proxy address is baked into the PIN/TAG schema UIDs.
    edgeResolver = await deployResolverProxy(
      "EdgeResolver",
      [await eas.getAddress()],
      [pinSchemaUID, tagSchemaUID, futureIndexerAddr, await registry.getAddress()],
      owner,
    );
    expect(await edgeResolver.getAddress()).to.equal(futureEdgeResolverAddr);

    // Deploy MirrorResolver behind a proxy (ADR-0048): impl + proxy, initialize() wires the
    // (predicted) indexer proxy address + owner. The proxy address is baked into the MIRROR UID.
    mirrorResolver = await deployResolverProxy(
      "MirrorResolver",
      [await eas.getAddress()],
      [futureIndexerAddr, ownerAddr],
      owner,
    );
    expect(await mirrorResolver.getAddress()).to.equal(futureMirrorResolverAddr);

    // Register schemas
    await (await registry.register("string name, bytes32 forSchema", futureIndexerAddr, false)).wait();
    await (await registry.register("string value", futureIndexerAddr, false)).wait(); // PROPERTY non-revocable (ADR-0052)
    await (await registry.register("", futureIndexerAddr, false)).wait(); // DATA: empty schema (ADR-0049)
    await (await registry.register("bytes32 definition", await edgeResolver.getAddress(), true)).wait();
    await (await registry.register("bytes32 definition, int256 weight", await edgeResolver.getAddress(), true)).wait();
    await (
      await registry.register("bytes32 transportDefinition, string uri", await mirrorResolver.getAddress(), true)
    ).wait();

    // Deploy EFSIndexer behind a proxy (ADR-0048)
    indexer = await deployIndexerProxy(
      await eas.getAddress(),
      anchorSchemaUID,
      propertySchemaUID,
      dataSchemaUID,
      owner,
    );
    expect(await indexer.getAddress()).to.equal(futureIndexerAddr);

    // Wire contracts (EdgeResolver gets both PIN and TAG schema UIDs)
    await indexer.wireContracts(
      await edgeResolver.getAddress(),
      pinSchemaUID,
      tagSchemaUID,
      ZeroAddress, // no sort overlay
      ZERO_BYTES32,
      await mirrorResolver.getAddress(),
      mirrorSchemaUID,
      await registry.getAddress(),
    );

    // Deploy Router. EFSRouter takes the EdgeResolver address — it calls
    // `edgeResolver.getActivePinTarget` for both file placement and PROPERTY value lookups.
    const RouterFactory = await ethers.getContractFactory("EFSRouter");
    router = await RouterFactory.deploy(
      await indexer.getAddress(),
      await eas.getAddress(),
      await edgeResolver.getAddress(),
      await registry.getAddress(),
      dataSchemaUID,
      // ADR-0053 systemAccount: zero here → router falls back to indexer.DEPLOYER() (= owner =
      // deployer in these unit tests), preserving the pre-ADR-0053 default-lens behavior.
      ethers.ZeroAddress,
      // ADR-0055 whiteoutResolver: zero → whiteout disabled (this suite predates WHITEOUT and
      // exercises only the positive resolution path), so the negative-mask reads are skipped.
      ethers.ZeroAddress,
    );
    await router.waitForDeployment();

    // Create root anchor
    rootUID = getUID(
      await (
        await eas.attest({
          schema: anchorSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: false,
            refUID: ZERO_BYTES32,
            data: enc.encode(["string", "bytes32"], ["root", ZERO_BYTES32]),
            value: 0n,
          },
        })
      ).wait(),
    );

    // Create /ideas/ folder
    ideasUID = getUID(
      await (
        await eas.attest({
          schema: anchorSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: false,
            refUID: rootUID,
            data: enc.encode(["string", "bytes32"], ["ideas", ZERO_BYTES32]),
            value: 0n,
          },
        })
      ).wait(),
    );

    // Create /transports/ tree
    const transportsUID = getUID(
      await (
        await eas.attest({
          schema: anchorSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: false,
            refUID: rootUID,
            data: enc.encode(["string", "bytes32"], ["transports", ZERO_BYTES32]),
            value: 0n,
          },
        })
      ).wait(),
    );

    const createTransport = async (name: string) =>
      getUID(
        await (
          await eas.attest({
            schema: anchorSchemaUID,
            data: {
              recipient: ZeroAddress,
              expirationTime: NO_EXPIRATION,
              revocable: false,
              refUID: transportsUID,
              data: enc.encode(["string", "bytes32"], [name, ZERO_BYTES32]),
              value: 0n,
            },
          })
        ).wait(),
      );

    onchainTransportUID = await createTransport("onchain");
    ipfsTransportUID = await createTransport("ipfs");
    arweaveTransportUID = await createTransport("arweave");
    httpsTransportUID = await createTransport("https");
    magnetTransportUID = await createTransport("magnet");
    s3TransportUID = await createTransport("s3");
    ftpTransportUID = await createTransport("ftp");

    // Wire /transports/ ancestry into MirrorResolver
    await mirrorResolver.setTransportsAnchor(transportsUID);
  });

  // ─── Helpers ──────────────────────────────────────────────────────────────

  async function createFileAnchor(parentUID: string, name: string): Promise<string> {
    return getUID(
      await (
        await eas.attest({
          schema: anchorSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: false,
            refUID: parentUID,
            data: enc.encode(["string", "bytes32"], [name, dataSchemaUID]),
            value: 0n,
          },
        })
      ).wait(),
    );
  }

  async function createFolder(parentUID: string, name: string): Promise<string> {
    return getUID(
      await (
        await eas.attest({
          schema: anchorSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: false,
            refUID: parentUID,
            data: enc.encode(["string", "bytes32"], [name, ZERO_BYTES32]),
            value: 0n,
          },
        })
      ).wait(),
    );
  }

  // DATA is an empty schema — pure identity (ADR-0049). The `content` arg is retained only
  // so callers can label what the DATA stands for in MIRRORs/PROPERTYs; the DATA itself
  // carries no inline payload.
  async function createData(_content: string, signer: Signer = owner): Promise<string> {
    return getUID(
      await (
        await eas.connect(signer).attest({
          schema: dataSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: false,
            refUID: ZERO_BYTES32,
            data: "0x",
            value: 0n,
          },
        })
      ).wait(),
    );
  }

  /**
   * Attach a PROPERTY to a container using the unified free-floating model
   * (ADR-0035 / ADR-0041): key anchor under the container, free-floating
   * PROPERTY(value), and a PIN binding them. Returns the PROPERTY UID.
   *
   * Binding cardinality is 1 (a key has one current value) — therefore PIN, not TAG.
   * Re-binding the same key auto-supersedes the prior PIN in O(1).
   */
  async function addProperty(
    containerUID: string,
    key: string,
    value: string,
    signer: Signer = owner,
  ): Promise<string> {
    let keyAnchorUID: string = await indexer.resolveAnchor(containerUID, key, propertySchemaUID);
    if (keyAnchorUID === ZERO_BYTES32) {
      keyAnchorUID = getUID(
        await (
          await eas.connect(signer).attest({
            schema: anchorSchemaUID,
            data: {
              recipient: ZeroAddress,
              expirationTime: NO_EXPIRATION,
              revocable: false,
              refUID: containerUID,
              data: enc.encode(["string", "bytes32"], [key, propertySchemaUID]),
              value: 0n,
            },
          })
        ).wait(),
      );
    }

    const propertyUID = getUID(
      await (
        await eas.connect(signer).attest({
          schema: propertySchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            // PROPERTY is non-revocable interned content (ADR-0052) — the value is shared
            // dumb content; the revocable claim is the PIN binding, not the value.
            revocable: false,
            refUID: ZERO_BYTES32,
            data: enc.encode(["string"], [value]),
            value: 0n,
          },
        })
      ).wait(),
    );

    await pinAtPath(propertyUID, keyAnchorUID, signer);
    return propertyUID;
  }

  async function addMirror(
    dataUID: string,
    transportUID: string,
    uri: string,
    signer: Signer = owner,
  ): Promise<string> {
    return getUID(
      await (
        await eas.connect(signer).attest({
          schema: mirrorSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: true,
            refUID: dataUID,
            data: enc.encode(["bytes32", "string"], [transportUID, uri]),
            value: 0n,
          },
        })
      ).wait(),
    );
  }

  /**
   * PIN a target to a definition (file placement, PROPERTY value binding).
   * Cardinality 1: re-attesting on the same (def, attester, schema) slot
   * supersedes the prior PIN automatically.
   */
  async function pinAtPath(targetUID: string, definitionUID: string, signer: Signer = owner): Promise<string> {
    const uid = getUID(
      await (
        await eas.connect(signer).attest({
          schema: pinSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: true,
            refUID: targetUID,
            data: enc.encode(["bytes32"], [definitionUID]),
            value: 0n,
          },
        })
      ).wait(),
    );
    activePinIndex.set(`${targetUID}|${definitionUID}|${await signer.getAddress()}`, uid);
    return uid;
  }

  /**
   * TAG a target with a definition (descriptive labels, sub-folder visibility).
   * Cardinality N: each new attestation accumulates in the active set.
   */
  async function tagAtPath(
    targetUID: string,
    definitionUID: string,
    signer: Signer = owner,
    weight: bigint = DEFAULT_TAG_WEIGHT,
  ): Promise<string> {
    const uid = getUID(
      await (
        await eas.connect(signer).attest({
          schema: tagSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: true,
            refUID: targetUID,
            data: enc.encode(["bytes32", "int256"], [definitionUID, weight]),
            value: 0n,
          },
        })
      ).wait(),
    );
    activeTagIndex.set(`${targetUID}|${definitionUID}|${await signer.getAddress()}`, uid);
    return uid;
  }
  // Silence unused warning for `tagAtPath` if only used in some tests later.
  // Note: don't `void activeTagIndex` here — at describe-block evaluation time it's
  // unassigned (set in beforeEach), and TS strict mode flags it as used-before-assigned.
  // The reference inside tagAtPath's body counts as usage and keeps the compiler happy.
  void tagAtPath;

  /** Full upload: DATA + PROPERTY(contentType) + MIRROR + PIN placement */
  async function uploadOnchain(
    content: string,
    contentType: string,
    targetAddress: string,
    anchorUID: string,
    signer: Signer = owner,
  ): Promise<string> {
    // Deploy SSTORE2 bytecode at target address
    const sstore2Bytecode = "0x00" + Buffer.from(content, "utf8").toString("hex");
    await setCode(targetAddress, sstore2Bytecode);

    const dataUID = await createData(content, signer);
    await addProperty(dataUID, "contentType", contentType, signer);
    await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`, signer);
    await pinAtPath(dataUID, anchorUID, signer);
    return dataUID;
  }

  /** Builds params array with owner's address as lenses (required for PIN-based lookup) */
  function ownerParams(...extra: { key: string; value: string }[]): { key: string; value: string }[] {
    return [{ key: "lenses", value: ownerAddr }, ...extra];
  }

  // ─── Tests ────────────────────────────────────────────────────────────────

  describe("EIP-6944: resolveMode()", function () {
    it('Should return bytes32("5219") for resolveMode', async function () {
      const mode = await router.resolveMode();
      expect(mode).to.equal(ethers.encodeBytes32String("5219"));
    });
  });

  // Nothing at write time ties a PIN's target to the kind of anchor it sits on: EdgeResolver keys
  // the slot by (definition, attester, targetSchema) and accepts any attestation as the definition.
  // The router's leaf tries the DATA-bucket anchor (forSchema = DATA_SCHEMA_UID) first and falls back
  // to the generic (folder, forSchema 0) one; the v1 SDK's resolveFilePathToAnchor copies that order
  // so file anchors written with forSchema 0 before sdk 1042784 still resolve. On chain, such a legacy
  // file and a DATA PIN on a folder are the same shape. These pin down what the leaf does with it.
  // Listings (the Explorer, EFSFileView) treat the same anchor as a folder.
  describe("a DATA placement PIN on a generic (folder) anchor", function () {
    it("is served as a file at that path while no same-name DATA-bucket anchor exists", async function () {
      const folder = await createFolder(ideasUID, "both");
      await uploadOnchain(
        "bytes pinned to a folder",
        "text/plain",
        "0x00000000000000000000000000000000000f0001",
        folder,
      );

      const [status, body] = await router.request(["ideas", "both"], ownerParams());
      expect(status).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString("utf8")).to.equal("bytes pinned to a folder");
    });

    it("is shadowed for every lens once anyone creates a same-name DATA-bucket anchor", async function () {
      const folder = await createFolder(ideasUID, "both");
      await uploadOnchain(
        "bytes pinned to a folder",
        "text/plain",
        "0x00000000000000000000000000000000000f0002",
        folder,
      );
      expect((await router.request(["ideas", "both"], ownerParams()))[0]).to.equal(200);

      // A stranger creates the DATA-bucket anchor; it holds nothing. The leaf now resolves to it first.
      await (
        await eas.connect(_user1).attest({
          schema: anchorSchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: false,
            refUID: ideasUID,
            data: enc.encode(["string", "bytes32"], ["both", dataSchemaUID]),
            value: 0n,
          },
        })
      ).wait();
      const [status, body] = await router.request(["ideas", "both"], ownerParams());
      expect(status).to.equal(404);
      // The leaf found the new anchor (not "Path does not exist") and it has no placement for the lens.
      expect(ethers.toUtf8String(body)).to.equal("Not Found: No data attached or lens unset");

      // The lens recovers with one placement at the new anchor.
      const fileAnchor = await indexer.resolveAnchor(ideasUID, "both", dataSchemaUID);
      await uploadOnchain("placed again", "text/plain", "0x00000000000000000000000000000000000f0005", fileAnchor);
      const [after, afterBody] = await router.request(["ideas", "both"], ownerParams());
      expect(after).to.equal(200);
      expect(ethers.toUtf8String(afterBody)).to.equal("placed again");
    });

    it("does not change how a well-formed file resolves: the DATA-bucket anchor is read first", async function () {
      const file = await createFileAnchor(ideasUID, "same.txt");
      await uploadOnchain("file bytes", "text/plain", "0x00000000000000000000000000000000000f0003", file);
      const folder = await createFolder(ideasUID, "same.txt");
      await uploadOnchain("folder bytes", "text/plain", "0x00000000000000000000000000000000000f0004", folder);

      const [status, body] = await router.request(["ideas", "same.txt"], ownerParams());
      expect(status).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString("utf8")).to.equal("file bytes");
    });
  });

  describe("On-chain file serving", function () {
    it("Should return 200, Content-Type, and ACTUAL file bytes for valid on-chain file", async function () {
      const fileContent = "Hello Decentralized World!";
      const targetAddress = "0x1234567890123456789012345678901234567890";
      const fileAnchorUID = await createFileAnchor(ideasUID, "test.md");

      await uploadOnchain(fileContent, "text/markdown", targetAddress, fileAnchorUID);

      const [statusCode, body, headers] = await router.request(["ideas", "test.md"], ownerParams());
      expect(statusCode).to.equal(200);

      const decodedBody = Buffer.from(ethers.getBytes(body)).toString("utf8");
      expect(decodedBody).to.equal(fileContent);

      const ctHeader = headers.find((h: any) => h.key === "Content-Type");
      expect(ctHeader?.value).to.equal("text/markdown");
    });

    it("Should strip the SSTORE2 0x00 prefix byte and return exact source bytes", async function () {
      const targetAddress = "0x0000000000000000000000000000000000000010";
      const originalBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
      await setCode(targetAddress, "0x00" + originalBytes.toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "bin_test.png");
      const dataUID = await createData("binary-png-content");
      await addProperty(dataUID, "contentType", "image/png");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body] = await router.request(["ideas", "bin_test.png"], ownerParams());
      expect(statusCode).to.equal(200);

      const returnedBytes = Buffer.from(ethers.getBytes(body));
      expect(returnedBytes.length).to.equal(originalBytes.length);
      expect(returnedBytes[0]).to.equal(0x89, "First byte should be 0x89, not 0x00 (SSTORE2 prefix).");
      expect(returnedBytes.toString("hex")).to.equal(originalBytes.toString("hex"));
    });

    it("Should return raw bytes without UTF-8 corruption for high-byte payloads", async function () {
      const targetAddress = "0x0000000000000000000000000000000000000011";
      const highBytes = Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x01, 0x80, 0xc0]);
      await setCode(targetAddress, "0x00" + highBytes.toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "raw_binary.bin");
      const dataUID = await createData("raw-binary-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body] = await router.request(["ideas", "raw_binary.bin"], ownerParams());
      expect(statusCode).to.equal(200);

      const returnedBytes = Buffer.from(ethers.getBytes(body));
      expect(returnedBytes.toString("hex")).to.equal(highBytes.toString("hex"));
      expect(returnedBytes[0]).to.equal(0xff, "0xFF must not become 0xEF (UTF-8 replacement).");
    });
  });

  describe("External URI delegation", function () {
    it("Should return message/external-body for IPFS URIs", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "ipfs.png");
      const dataUID = await createData("ipfs-content");
      await addProperty(dataUID, "contentType", "image/png");
      await addMirror(dataUID, ipfsTransportUID, "ipfs://QmXxxx");
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, , headers] = await router.request(["ideas", "ipfs.png"], ownerParams());
      expect(statusCode).to.equal(200);

      const ctHeader = headers.find((h: any) => h.key === "Content-Type");
      expect(ctHeader?.value).to.include("message/external-body");
      expect(ctHeader?.value).to.include('URL="ipfs://QmXxxx"');
    });

    it("Should return message/external-body for ar:// URIs", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "arweave.md");
      const dataUID = await createData("arweave-content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, arweaveTransportUID, "ar://abc123XYZ");
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, , headers] = await router.request(["ideas", "arweave.md"], ownerParams());
      expect(statusCode).to.equal(200);
      const ctHeader = headers.find((h: any) => h.key === "Content-Type");
      expect(ctHeader?.value).to.include('URL="ar://abc123XYZ"');
    });

    it("Should return message/external-body for https:// URIs", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "https_file.md");
      const dataUID = await createData("https-content");
      await addProperty(dataUID, "contentType", "text/html");
      await addMirror(dataUID, httpsTransportUID, "https://example.com/file.txt");
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, , headers] = await router.request(["ideas", "https_file.md"], ownerParams());
      expect(statusCode).to.equal(200);
      const ctHeader = headers.find((h: any) => h.key === "Content-Type");
      expect(ctHeader?.value).to.include('URL="https://example.com/file.txt"');
    });

    it("Should return message/external-body for magnet: URIs", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "torrent.iso");
      const dataUID = await createData("magnet-content");
      await addProperty(dataUID, "contentType", "application/x-iso9660-image");
      await addMirror(dataUID, magnetTransportUID, "magnet:?xt=urn:btih:ABCDEF123456");
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, , headers] = await router.request(["ideas", "torrent.iso"], ownerParams());
      expect(statusCode).to.equal(200);
      const ctHeader = headers.find((h: any) => h.key === "Content-Type");
      expect(ctHeader?.value).to.include('URL="magnet:?xt=urn:btih:ABCDEF123456"');
    });

    // Newly-allowlisted schemes (this PR widened MirrorResolver to ftp/s3/gs/dat/
    // rsync/bittorrent). The router must serve them as external-body redirects too —
    // not fall through and return the raw URI string as the response body.
    it("Should return message/external-body for s3:// URIs (newly-allowlisted scheme)", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "bucket.bin");
      const dataUID = await createData("s3-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, s3TransportUID, "s3://my-bucket/path/object.bin");
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body, headers] = await router.request(["ideas", "bucket.bin"], ownerParams());
      expect(statusCode).to.equal(200);
      // Body must be empty (a redirect), NOT the raw URI string.
      expect(body).to.equal("0x");
      const ctHeader = headers.find((h: any) => h.key === "Content-Type");
      expect(ctHeader?.value).to.include("message/external-body");
      expect(ctHeader?.value).to.include('URL="s3://my-bucket/path/object.bin"');
    });

    it("Should return message/external-body for ftp:// URIs (newly-allowlisted scheme)", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "legacy.txt");
      const dataUID = await createData("ftp-content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, ftpTransportUID, "ftp://ftp.example.com/pub/legacy.txt");
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body, headers] = await router.request(["ideas", "legacy.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      expect(body).to.equal("0x");
      const ctHeader = headers.find((h: any) => h.key === "Content-Type");
      expect(ctHeader?.value).to.include("message/external-body");
      expect(ctHeader?.value).to.include('URL="ftp://ftp.example.com/pub/legacy.txt"');
    });

    // P2 (PR #24, Codex): the MIRROR uri is attester-controlled and MirrorResolver validates only the
    // scheme prefix + length (ADR-0023) — NOT the body. A uri carrying `"`, control bytes, or `\` would
    // otherwise be interpolated verbatim into the URL="..." quoted-string and inject header parameters.
    // The router must strip those bytes (ADR-0024) before emitting the header.
    it("Should sanitize a hostile MIRROR uri (quote/control/backslash) out of the external-body header", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "evil.bin");
      const dataUID = await createData("evil-content");
      await addProperty(dataUID, "contentType", "text/plain");
      // Passes length + transport-ancestry, so MirrorResolver stores it. Body carries a
      // quote (breaks the URL param), CR/LF (header injection), and a backslash.
      const hostileUri = 'ipfs://QmABC"\r\ninjected="evil\\x';
      await addMirror(dataUID, ipfsTransportUID, hostileUri);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, , headers] = await router.request(["ideas", "evil.bin"], ownerParams());
      expect(statusCode).to.equal(200);
      const ctHeader = headers.find((h: any) => h.key === "Content-Type");
      expect(ctHeader?.value).to.include("message/external-body");
      // The dangerous bytes are stripped, leaving a faithful (if mangled) redirect — no breakout.
      expect(ctHeader?.value).to.include('URL="ipfs://QmABCinjected=evilx"');
      expect(ctHeader?.value, "no CR").to.not.include("\r");
      expect(ctHeader?.value, "no LF").to.not.include("\n");
      expect(ctHeader?.value, "no backslash").to.not.include("\\");
      // Exactly the structural quotes remain (2 for URL=, 2 for content-type=) — none injected.
      expect((ctHeader!.value.match(/"/g) || []).length, "only structural quotes").to.equal(4);
    });
  });

  describe("EIP-7617: Chunking", function () {
    it("Should paginate through all chunks via web3-next-chunk headers (3-chunk file)", async function () {
      const c0 = "0x0000000000000000000000000000000000000030";
      const c1 = "0x0000000000000000000000000000000000000031";
      const c2 = "0x0000000000000000000000000000000000000032";

      const d0 = Buffer.from("CHUNK_ZERO_DATA");
      const d1 = Buffer.from("CHUNK_ONE_DATA!");
      const d2 = Buffer.from("CHUNK_TWO_FINAL");

      await setCode(c0, "0x00" + d0.toString("hex"));
      await setCode(c1, "0x00" + d1.toString("hex"));
      await setCode(c2, "0x00" + d2.toString("hex"));

      const EFSBytesStore = await ethers.getContractFactory("EFSBytesStore");
      const chunkedFile = await EFSBytesStore.deploy([c0, c1, c2], "application/octet-stream");
      await chunkedFile.waitForDeployment();
      const mgr = await chunkedFile.getAddress();

      const fileAnchorUID = await createFileAnchor(ideasUID, "chunked.bin");
      const dataUID = await createData("chunked-file-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${mgr}`);
      await pinAtPath(dataUID, fileAnchorUID);

      // Chunk 0: web3-next-chunk must be a leading-slash URL that re-emits the
      // path + the lenses param and bumps chunk → 1 (ADR-0058). A bare "?chunk=1"
      // would throw in web3protocol-js; dropping lenses would re-resolve chunk 1
      // under a different attester.
      const [s0, b0, h0] = await router.request(["ideas", "chunked.bin"], ownerParams({ key: "chunk", value: "0" }));
      expect(s0).to.equal(200);
      expect(Buffer.from(ethers.getBytes(b0)).toString()).to.equal(d0.toString());
      const next0 = h0.find((h: any) => h.key === "web3-next-chunk");
      expect(next0, "Chunk 0 must have web3-next-chunk header").to.not.be.undefined; // eslint-disable-line @typescript-eslint/no-unused-expressions
      expect(next0.value).to.equal(`/ideas/chunked.bin?lenses=${ownerAddr}&chunk=1`);

      // Chunk 1: same path + lenses preserved, chunk bumped → 2
      const [s1, b1, h1] = await router.request(["ideas", "chunked.bin"], ownerParams({ key: "chunk", value: "1" }));
      expect(s1).to.equal(200);
      expect(Buffer.from(ethers.getBytes(b1)).toString()).to.equal(d1.toString());
      const next1 = h1.find((h: any) => h.key === "web3-next-chunk");
      expect(next1, "Chunk 1 must have web3-next-chunk header").to.not.be.undefined; // eslint-disable-line @typescript-eslint/no-unused-expressions
      expect(next1.value).to.equal(`/ideas/chunked.bin?lenses=${ownerAddr}&chunk=2`);

      // Chunk 2 (last): must NOT have web3-next-chunk
      const [s2, b2, h2] = await router.request(["ideas", "chunked.bin"], ownerParams({ key: "chunk", value: "2" }));
      expect(s2).to.equal(200);
      expect(Buffer.from(ethers.getBytes(b2)).toString()).to.equal(d2.toString());
      const next2 = h2.find((h: any) => h.key === "web3-next-chunk");
      expect(next2, "Last chunk must NOT have web3-next-chunk header").to.be.undefined; // eslint-disable-line @typescript-eslint/no-unused-expressions
    });

    it("Should percent-encode the next-chunk URL so a multi-address lenses list round-trips (ADR-0058)", async function () {
      const a0 = "0x0000000000000000000000000000000000000050";
      const a1 = "0x0000000000000000000000000000000000000051";
      await setCode(a0, "0x00" + Buffer.from("AA").toString("hex"));
      await setCode(a1, "0x00" + Buffer.from("BB").toString("hex"));
      const EFSBytesStore = await ethers.getContractFactory("EFSBytesStore");
      const store = await EFSBytesStore.deploy([a0, a1], "application/octet-stream");
      await store.waitForDeployment();
      const mgr = await store.getAddress();

      const fileAnchorUID = await createFileAnchor(ideasUID, "comma.bin");
      const dataUID = await createData("comma-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${mgr}`);
      await pinAtPath(dataUID, fileAnchorUID);

      // A 2-address lenses list: owner first (owns the pin) so resolution succeeds.
      const second = "0x1111111111111111111111111111111111111111";
      const [s0, , h0] = await router.request(
        ["ideas", "comma.bin"],
        [
          { key: "lenses", value: `${ownerAddr},${second}` },
          { key: "chunk", value: "0" },
        ],
      );
      expect(s0).to.equal(200);
      const next0 = h0.find((h: any) => h.key === "web3-next-chunk"); // eslint-disable-line @typescript-eslint/no-explicit-any
      // The comma in the lenses VALUE must be percent-encoded (%2C) so the client's
      // URLSearchParams decodes it back to one `lenses` param of "addr,addr".
      expect(next0.value).to.equal(`/ideas/comma.bin?lenses=${ownerAddr}%2C${second}&chunk=1`);
    });

    it("Should serve an empty on-chain store (0 chunks) as 200 empty, not 404 (ADR-0058 parity with EFSBytesStore)", async function () {
      const EFSBytesStore = await ethers.getContractFactory("EFSBytesStore");
      const emptyStore = await EFSBytesStore.deploy([], "text/plain");
      await emptyStore.waitForDeployment();
      const mgr = await emptyStore.getAddress();

      const fileAnchorUID = await createFileAnchor(ideasUID, "empty.txt");
      const dataUID = await createData("empty-file-content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${mgr}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [status, body, headers] = await router.request(["ideas", "empty.txt"], ownerParams());
      expect(status).to.equal(200);
      expect(ethers.getBytes(body).length).to.equal(0);
      const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(ct.value).to.equal("text/plain");
      const next = headers.find((h: any) => h.key === "web3-next-chunk"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(next, "empty store has no next-chunk").to.be.undefined; // eslint-disable-line @typescript-eslint/no-unused-expressions
    });

    it("Should sanitize an attacker-controlled contentType in the web3:// Content-Type header (ADR-0024/0058)", async function () {
      const c0 = "0x0000000000000000000000000000000000000046";
      await setCode(c0, "0x00" + Buffer.from("hi").toString("hex"));
      const EFSBytesStore = await ethers.getContractFactory("EFSBytesStore");
      const store = await EFSBytesStore.deploy([c0], "application/octet-stream");
      await store.waitForDeployment();
      const mgr = await store.getAddress();

      const fileAnchorUID = await createFileAnchor(ideasUID, "evil.bin");
      const dataUID = await createData("evil-content");
      // Attacker-controlled contentType PROPERTY: CRLF header-injection + a quote.
      await addProperty(dataUID, "contentType", 'text/html"\r\nX-Injected: yes');
      await addMirror(dataUID, onchainTransportUID, `web3://${mgr}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [status, , headers] = await router.request(["ideas", "evil.bin"], ownerParams());
      expect(status).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      // CR, LF, and the quote must be stripped so no second header can be injected.
      expect(ct.value).to.not.match(/[\r\n"\\]/);
      expect(ct.value).to.equal("text/htmlX-Injected: yes");
    });

    it("Should return 404 for out-of-bounds chunk index", async function () {
      const c0 = "0x0000000000000000000000000000000000000040";
      await setCode(c0, "0x00" + Buffer.from("data").toString("hex"));

      const EFSBytesStore = await ethers.getContractFactory("EFSBytesStore");
      const chunkedFile = await EFSBytesStore.deploy([c0], "application/octet-stream");
      await chunkedFile.waitForDeployment();
      const mgr = await chunkedFile.getAddress();

      const fileAnchorUID = await createFileAnchor(ideasUID, "oob.bin");
      const dataUID = await createData("oob-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${mgr}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode] = await router.request(["ideas", "oob.bin"], ownerParams({ key: "chunk", value: "99" }));
      expect(statusCode).to.equal(404);
    });

    it("Should reassemble all chunks byte-for-byte matching the original binary source", async function () {
      const chunks = [
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
        Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      ];
      const originalFull = Buffer.concat(chunks);

      const addrs = [
        "0x0000000000000000000000000000000000000050",
        "0x0000000000000000000000000000000000000051",
        "0x0000000000000000000000000000000000000052",
      ];
      for (let i = 0; i < chunks.length; i++) {
        await setCode(addrs[i], "0x00" + chunks[i].toString("hex"));
      }

      const EFSBytesStore = await ethers.getContractFactory("EFSBytesStore");
      const chunkedFile = await EFSBytesStore.deploy(addrs, "application/octet-stream");
      await chunkedFile.waitForDeployment();
      const mgr = await chunkedFile.getAddress();

      const fileAnchorUID = await createFileAnchor(ideasUID, "full_concat.png");
      const dataUID = await createData("full-concat-content");
      await addProperty(dataUID, "contentType", "image/png");
      await addMirror(dataUID, onchainTransportUID, `web3://${mgr}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const result: number[] = [];
      for (let i = 0; i < chunks.length; i++) {
        const [statusCode, body] = await router.request(
          ["ideas", "full_concat.png"],
          ownerParams({ key: "chunk", value: String(i) }),
        );
        expect(statusCode).to.equal(200);
        for (const b of ethers.getBytes(body)) result.push(b);
      }

      const reassembled = Buffer.from(result);
      expect(reassembled.length).to.equal(originalFull.length);
      expect(reassembled.toString("hex")).to.equal(originalFull.toString("hex"));
    });

    it("Should detect EFSBytesStore via staticcall to chunkCount() with correct selector", async function () {
      const chunk0 = "0x0000000000000000000000000000000000000020";
      await setCode(chunk0, "0x00" + Buffer.from("hello").toString("hex"));

      const EFSBytesStore = await ethers.getContractFactory("EFSBytesStore");
      const chunkedFile = await EFSBytesStore.deploy([chunk0], "application/octet-stream");
      await chunkedFile.waitForDeployment();

      expect(await chunkedFile.chunkCount()).to.equal(1n);
      const iface = EFSBytesStore.interface;
      const selector = iface.getFunction("chunkCount")!.selector;
      expect(selector).to.equal("0xf91f0937");
    });
  });

  describe("Deep path resolution", function () {
    it("Should resolve deeply nested files across multiple folders", async function () {
      const deepUID = await createFolder(ideasUID, "deep");
      const nestedUID = await createFolder(deepUID, "nested");

      const targetAddress = "0x1234567890123456789012345678901234567891";
      const fileContent = "Deep Space Nine";
      await setCode(targetAddress, "0x00" + Buffer.from(fileContent).toString("hex"));

      const fileAnchorUID = await createFileAnchor(nestedUID, "deep_test.md");
      const dataUID = await createData(fileContent);
      await addProperty(dataUID, "contentType", "text/markdown");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body, headers] = await router.request(
        ["ideas", "deep", "nested", "deep_test.md"],
        ownerParams(),
      );
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString("utf8")).to.equal(fileContent);
      expect(headers.find((h: any) => h.key === "Content-Type")?.value).to.equal("text/markdown");
    });
  });

  describe("Lenses (multi-attester)", function () {
    it("Should parse comma-separated lenses list and filter file visibility", async function () {
      const u1 = "0x1111111111111111111111111111111111111111";
      const u2 = "0x2222222222222222222222222222222222222222";

      const targetAddress1 = "0x0000000000000000000000000000000000000071";
      const targetAddress2 = "0x0000000000000000000000000000000000000072";
      await setCode(targetAddress1, "0x00" + Buffer.from("User 1 Data").toString("hex"));
      await setCode(targetAddress2, "0x00" + Buffer.from("User 2 Data").toString("hex"));

      // Create file anchor
      const fileAnchorUID = await createFileAnchor(ideasUID, "shared.txt");

      // User 1 uploads
      await ethers.provider.send("hardhat_impersonateAccount", [u1]);
      const signer1 = await ethers.getSigner(u1);
      await owner.sendTransaction({ to: u1, value: ethers.parseEther("1.0") });

      const data1UID = await createData("User 1 Data", signer1);
      await addProperty(data1UID, "contentType", "text/plain", signer1);
      await addMirror(data1UID, onchainTransportUID, `web3://${targetAddress1}`, signer1);
      await pinAtPath(data1UID, fileAnchorUID, signer1);

      // User 2 uploads
      await ethers.provider.send("hardhat_impersonateAccount", [u2]);
      const signer2 = await ethers.getSigner(u2);
      await owner.sendTransaction({ to: u2, value: ethers.parseEther("1.0") });

      const data2UID = await createData("User 2 Data", signer2);
      await addProperty(data2UID, "contentType", "text/plain", signer2);
      await addMirror(data2UID, onchainTransportUID, `web3://${targetAddress2}`, signer2);
      await pinAtPath(data2UID, fileAnchorUID, signer2);

      // Request with ONLY User 2
      const [statusCode2, body2] = await router.request(["ideas", "shared.txt"], [{ key: "lenses", value: u2 }]);
      expect(statusCode2).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body2)).toString()).to.equal("User 2 Data");

      // Request with [u1, u2] -> should resolve u1 (first match)
      const [statusCodeRev, bodyRev] = await router.request(
        ["ideas", "shared.txt"],
        [{ key: "lenses", value: `${u1},${u2}` }],
      );
      expect(statusCodeRev).to.equal(200);
      expect(Buffer.from(ethers.getBytes(bodyRev)).toString()).to.equal("User 1 Data");
    });

    /** Two impersonated authors, each with their own bytes at /ideas/<name>. */
    async function twoAuthorsAt(name: string): Promise<[string, string]> {
      const authors = ["0x3333333333333333333333333333333333333333", "0x4444444444444444444444444444444444444444"];
      const fileAnchorUID = await createFileAnchor(ideasUID, name);
      for (const [i, addr] of authors.entries()) {
        await ethers.provider.send("hardhat_impersonateAccount", [addr]);
        const signer = await ethers.getSigner(addr);
        await owner.sendTransaction({ to: addr, value: ethers.parseEther("1.0") });
        const store = ethers.getAddress(`0x00000000000000000000000000000000000000a${i}`);
        await setCode(store, "0x00" + Buffer.from(`Author ${i + 1} Data`).toString("hex"));
        const dataUID = await createData(`Author ${i + 1} Data`, signer);
        await addProperty(dataUID, "contentType", "text/plain", signer);
        await addMirror(dataUID, onchainTransportUID, `web3://${store}`, signer);
        await pinAtPath(dataUID, fileAnchorUID, signer);
      }
      return [authors[0], authors[1]];
    }

    it("Should extend the lens list, in order, when the lenses key repeats", async function () {
      const [a1, a2] = await twoAuthorsAt("repeated-key.txt");
      // Before: each repeat replaced the list, so this served author 2 and skipped author 1.
      const [status, body] = await router.request(
        ["ideas", "repeated-key.txt"],
        [
          { key: "lenses", value: a1 },
          { key: "lenses", value: a2 },
        ],
      );
      expect(status).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("Author 1 Data");
    });

    it("Should match no one for a lens with characters after its 40 hex digits (ADR-0019)", async function () {
      const [a1] = await twoAuthorsAt("trailing-lens.txt");
      // Before: the first 40 digits were read and the rest ignored, so `<a1>ff` served a1's file.
      const [status] = await router.request(["ideas", "trailing-lens.txt"], [{ key: "lenses", value: `${a1}ff` }]);
      expect(status).to.equal(404);
      // Spaces around an address are still fine.
      const [spaced, body] = await router.request(
        ["ideas", "trailing-lens.txt"],
        [{ key: "lenses", value: ` ${a1}  ` }],
      );
      expect(spaced).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("Author 1 Data");
    });

    it("Should fall through a repeated lenses key's empty lens to the next one", async function () {
      const [, a2] = await twoAuthorsAt("nobody-first.txt");
      const nobody = "0x5555555555555555555555555555555555555555";
      const [status, body] = await router.request(
        ["ideas", "nobody-first.txt"],
        [
          { key: "lenses", value: nobody },
          { key: "lenses", value: a2 },
        ],
      );
      expect(status).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("Author 2 Data");

      // An empty value adds no one.
      const [kept, keptBody] = await router.request(
        ["ideas", "nobody-first.txt"],
        [
          { key: "lenses", value: a2 },
          { key: "lenses", value: "" },
        ],
      );
      expect(kept).to.equal(200);
      expect(Buffer.from(ethers.getBytes(keptBody)).toString()).to.equal("Author 2 Data");
    });

    it("Should stop at 20 lenses, whether they come in one key or several", async function () {
      const [a1] = await twoAuthorsAt("lens-cap.txt");
      const junk = Array.from({ length: 20 }, (_, i) => ethers.zeroPadValue(ethers.toBeHex(0x6000 + i), 20));
      // a1 is the 21st lens either way, so it is dropped and nothing is served.
      const [oneKey] = await router.request(
        ["ideas", "lens-cap.txt"],
        [{ key: "lenses", value: [...junk, a1].join(",") }],
      );
      expect(oneKey).to.equal(404);
      const [twoKeys] = await router.request(
        ["ideas", "lens-cap.txt"],
        [
          { key: "lenses", value: junk.join(",") },
          { key: "lenses", value: a1 },
        ],
      );
      expect(twoKeys).to.equal(404);
      // The 20th lens is still read.
      const [twentieth, body] = await router.request(
        ["ideas", "lens-cap.txt"],
        [{ key: "lenses", value: [...junk.slice(0, 19), a1].join(",") }],
      );
      expect(twentieth).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("Author 1 Data");
    });
  });

  describe("Edge Cases", function () {
    it("Should return 404 for empty resource path", async function () {
      const [statusCode, body] = await router.request([], []);
      expect(statusCode).to.equal(404);
      expect(Buffer.from(ethers.getBytes(body)).toString("utf8")).to.include("Empty path");
    });

    it("Should return 404 for nonexistent path", async function () {
      const [statusCode] = await router.request(["nonexistent", "file.txt"], []);
      expect(statusCode).to.equal(404);
    });

    it("Should return 404 when no mirror available", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "no_mirror.txt");
      const dataUID = await createData("no-mirror-content");
      await addProperty(dataUID, "contentType", "text/plain");
      // No mirror created
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body] = await router.request(["ideas", "no_mirror.txt"], ownerParams());
      expect(statusCode).to.equal(404);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.include("No mirror");
    });

    it("Should treat malformed chunk param as chunk 0", async function () {
      const targetAddress = "0x0000000000000000000000000000000000000060";
      await setCode(targetAddress, "0x00" + Buffer.from("chunk zero data").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "malformed.bin");
      const dataUID = await createData("malformed-chunk-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      // "abc" is not numeric, _parseUint returns 0
      const [statusCode, body] = await router.request(
        ["ideas", "malformed.bin"],
        ownerParams({ key: "chunk", value: "abc" }),
      );
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("chunk zero data");
    });

    it("Should answer 404, not revert, for an all-digit chunk index longer than a uint256", async function () {
      const c0 = "0x0000000000000000000000000000000000000061";
      await setCode(c0, "0x00" + Buffer.from("data").toString("hex"));

      const EFSBytesStore = await ethers.getContractFactory("EFSBytesStore");
      const chunkedFile = await EFSBytesStore.deploy([c0], "application/octet-stream");
      await chunkedFile.waitForDeployment();

      const fileAnchorUID = await createFileAnchor(ideasUID, "huge-index.bin");
      const dataUID = await createData("huge-index-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${await chunkedFile.getAddress()}`);
      await pinAtPath(dataUID, fileAnchorUID);

      // 2^256 has 78 digits; 80 nines overflowed checked arithmetic in _parseUint and reverted the
      // whole request() call. The parser now saturates, and the bounds check answers 404.
      const [statusCode] = await router.request(
        ["ideas", "huge-index.bin"],
        ownerParams({ key: "chunk", value: "9".repeat(80) }),
      );
      expect(statusCode).to.equal(404);

      // The index was parsed before the router knew the target's kind, so a plain (unchunked)
      // SSTORE2 target reverted too. It ignores ?chunk= and serves the whole file.
      const plain = "0x0000000000000000000000000000000000000062";
      await setCode(plain, "0x00" + Buffer.from("plain").toString("hex"));
      const plainAnchor = await createFileAnchor(ideasUID, "huge-index-plain.bin");
      const plainData = await createData("huge-index-plain");
      await addProperty(plainData, "contentType", "application/octet-stream");
      await addMirror(plainData, onchainTransportUID, `web3://${plain}`);
      await pinAtPath(plainData, plainAnchor);
      const [plainStatus, plainBody] = await router.request(
        ["ideas", "huge-index-plain.bin"],
        ownerParams({ key: "chunk", value: "9".repeat(80) }),
      );
      expect(plainStatus).to.equal(200);
      expect(Buffer.from(ethers.getBytes(plainBody)).toString()).to.equal("plain");
    });

    it("Should return 500 when only mirror has a malformed web3:// URI (no valid address)", async function () {
      // A malformed web3:// URI is filtered out in _getBestMirrorURI before committing.
      // hadMirrors=true (the mirror existed) but best="" → router returns 500, not 404.
      const fileAnchorUID = await createFileAnchor(ideasUID, "bad_uri.bin");
      const dataUID = await createData("bad-uri-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, "web3://short"); // too short to parse an address
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode] = await router.request(["ideas", "bad_uri.bin"], ownerParams());
      expect(statusCode).to.equal(500);
    });

    it("Should ignore mirrors attached by third parties not in lenses", async function () {
      // owner places the file and attaches a valid onchain mirror
      // user1 (not in lenses) attaches an https mirror to the same DATA
      // Router should only consider owner's mirror
      const u1 = "0x1111111111111111111111111111111111111113";
      await ethers.provider.send("hardhat_impersonateAccount", [u1]);
      const signer1 = await ethers.getSigner(u1);
      await owner.sendTransaction({ to: u1, value: ethers.parseEther("1.0") });

      const targetAddress = "0x0000000000000000000000000000000000000090";
      await setCode(targetAddress, "0x00" + Buffer.from("owner content").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "spam_test.txt");
      const dataUID = await createData("spam-content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await addMirror(dataUID, httpsTransportUID, "https://evil.example/hijack", signer1); // third-party mirror
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body, headers] = await router.request(["ideas", "spam_test.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      // Must serve owner's onchain mirror, not the third-party https mirror
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("owner content");
      // Content-Type should not be message/external-body (which https would produce)
      const ct = headers.find((h: any) => h.key === "Content-Type")?.value ?? "";
      expect(ct).to.not.include("evil.example");
    });

    it("Should fall back to ipfs:// when web3:// mirror has a malformed address", async function () {
      // Router skips the invalid web3:// and uses the next-best valid mirror.
      const fileAnchorUID = await createFileAnchor(ideasUID, "fallback.txt");
      const dataUID = await createData("fallback-content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, "web3://short"); // invalid
      await addMirror(dataUID, ipfsTransportUID, "ipfs://QmFallback");
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, , headers] = await router.request(["ideas", "fallback.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type")?.value ?? "";
      expect(ct).to.include("ipfs://QmFallback");
    });

    it("Should default to application/octet-stream when no contentType PROPERTY", async function () {
      const targetAddress = "0x0000000000000000000000000000000000000080";
      await setCode(targetAddress, "0x00" + Buffer.from("no-ct").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "no_ct.bin");
      const dataUID = await createData("no-ct-content");
      // No contentType PROPERTY
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, , headers] = await router.request(["ideas", "no_ct.bin"], ownerParams());
      expect(statusCode).to.equal(200);
      expect(headers.find((h: any) => h.key === "Content-Type")?.value).to.equal("application/octet-stream");
    });

    it("Should reject a revocable PROPERTY attestation at the resolver (ADR-0052)", async function () {
      // ADR-0052: PROPERTY is NON-revocable interned content — a value is dumb shared content,
      // not a claim. EFSIndexer.onAttest rejects a revocable PROPERTY (`attestation.revocable`),
      // exactly as it does for ANCHOR and DATA. The revocable claim lives in the PIN, not here.
      await expect(
        eas.attest({
          schema: propertySchemaUID,
          data: {
            recipient: ZeroAddress,
            expirationTime: NO_EXPIRATION,
            revocable: true, // <- rejected: PROPERTY must be non-revocable
            refUID: ZERO_BYTES32,
            data: enc.encode(["string"], ["image/png"]),
            value: 0n,
          },
        }),
      ).to.be.reverted;
    });

    it("Should remove/change a contentType by revoking the binding PIN; value untouched (ADR-0052)", async function () {
      // PROPERTY values are non-revocable (ADR-0052): removal/change of a property is done by
      // revoking or superseding the PIN (the binding), never the value. Revoke the binding PIN —
      // getActivePinTarget returns 0x0, so the lookup short-circuits and the value is left intact.
      const targetAddress = ethers.getAddress("0x0000000000000000000000000000000000000091");
      await setCode(targetAddress, "0x00" + Buffer.from("revoke-pin").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "revoke_pin.png");
      const dataUID = await createData("revoke-pin-content");
      const propertyUID = await addProperty(dataUID, "contentType", "image/png");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [, , headersBefore] = await router.request(["ideas", "revoke_pin.png"], ownerParams());
      expect(headersBefore.find((h: any) => h.key === "Content-Type")?.value).to.equal("image/png");

      // Revoke the contentType binding PIN (target=propertyUID, definition=keyAnchorUID).
      // addProperty recorded it in activePinIndex under `${target}|${definition}|${attester}`.
      const keyAnchorUID = await indexer.resolveAnchor(dataUID, "contentType", propertySchemaUID);
      const bindingPinUID = activePinIndex.get(`${propertyUID}|${keyAnchorUID}|${ownerAddr}`);
      await eas.revoke({ schema: pinSchemaUID, data: { uid: bindingPinUID!, value: 0n } });

      const [statusAfter, , headersAfter] = await router.request(["ideas", "revoke_pin.png"], ownerParams());
      expect(statusAfter).to.equal(200);
      expect(headersAfter.find((h: any) => h.key === "Content-Type")?.value).to.equal("application/octet-stream");
    });

    it("Should serve content with no ?lenses= param (falls back to EFS deployer)", async function () {
      // When no lenses param is supplied, _findDataAtPath falls back to
      // indexer.DEPLOYER(). In tests owner IS the deployer, so owner's DATA
      // (placed via PIN) should be found.
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000A0");
      await setCode(targetAddress, "0x00" + Buffer.from("bare web3 content").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "bare_web3.txt");
      const dataUID = await createData("bare web3 content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      // Request with NO lenses param — empty array
      const [statusCode, body] = await router.request(["ideas", "bare_web3.txt"], []);
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("bare web3 content");
    });

    it("Should resolve ?caller= param to serve that user's files when no lenses", async function () {
      // user1 creates a file, requesting with ?caller=user1 (no lenses) should find it
      const [, user1] = await ethers.getSigners();
      const user1Addr = await user1.getAddress();

      const fileAnchorUID = await createFileAnchor(ideasUID, "caller_test.txt");
      const dataUID = await createData("caller content", user1);
      await addProperty(dataUID, "contentType", "text/plain", user1);
      await addMirror(dataUID, ipfsTransportUID, "ipfs://QmCallerTest", user1);
      await pinAtPath(dataUID, fileAnchorUID, user1);

      // With ?caller=user1 and no lenses — should find user1's file
      const [statusCode, , headers] = await router.request(
        ["ideas", "caller_test.txt"],
        [{ key: "caller", value: user1Addr }],
      );
      expect(statusCode).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type")?.value ?? "";
      expect(ct).to.include("ipfs://QmCallerTest");
    });

    it("Should return no data for an explicit empty ?lenses= even when caller/system have content", async function () {
      // Viewer sovereignty (specs/overview.md §Lenses, ADR-0039/0053): the `system` lens is
      // default-on but USER-REMOVABLE. An explicit empty `?lenses=` means the user has removed
      // every lens (including system), so the router must return NO data — it must NOT fall back
      // to caller/system. This is distinct from an ABSENT ?lenses= param (next test), which DOES
      // keep the caller→system fallback. The distinction is the presence of the `lenses` key in
      // the parsed query params, not the emptiness of its value.
      //
      // owner is both the caller (msg.sender on the eth_call) and the system lens
      // (systemAccount is unset in these unit tests, so _systemLens() == indexer.DEPLOYER() == owner).
      // So absent the fix, owner's placement below WOULD be served. With the fix, explicit empty
      // ?lenses= short-circuits to no data.
      const fileAnchorUID = await createFileAnchor(ideasUID, "explicit_empty.txt");
      const dataUID = await createData("explicit empty lens content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, ipfsTransportUID, "ipfs://QmExplicitEmpty");
      await pinAtPath(dataUID, fileAnchorUID);

      // Sanity: with owner as an explicit lens, the file resolves (200).
      const [okStatus] = await router.request(["ideas", "explicit_empty.txt"], ownerParams());
      expect(okStatus).to.equal(200);

      // Explicit empty ?lenses= → user removed all lenses → 404, no fallback to caller/system.
      const [statusCode] = await router.request(["ideas", "explicit_empty.txt"], [{ key: "lenses", value: "" }]);
      expect(statusCode).to.equal(404);
    });

    it("Should keep the caller→system fallback when ?lenses= is absent entirely", async function () {
      // Absent ?lenses= (no `lenses` key in params at all) preserves the documented
      // caller→system fallback. owner == caller == system lens here, so owner's placement
      // resolves. Contrast with the explicit-empty case above, which returns 404.
      const fileAnchorUID = await createFileAnchor(ideasUID, "absent_lenses.txt");
      const dataUID = await createData("absent lens content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, ipfsTransportUID, "ipfs://QmAbsentLenses");
      await pinAtPath(dataUID, fileAnchorUID);

      // No `lenses` key at all → fallback applies → 200.
      const [statusCode, , headers] = await router.request(["ideas", "absent_lenses.txt"], []);
      expect(statusCode).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type")?.value ?? "";
      expect(ct).to.include("ipfs://QmAbsentLenses");
    });

    it("Should prefer ar:// over ipfs:// when both mirrors exist", async function () {
      // ar:// priority = 1, ipfs:// priority = 2 — arweave should win
      const fileAnchorUID = await createFileAnchor(ideasUID, "priority_test.txt");
      const dataUID = await createData("priority-content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, ipfsTransportUID, "ipfs://QmPriorityTest");
      await addMirror(dataUID, arweaveTransportUID, "ar://ArweavePriorityTest");
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, , headers] = await router.request(["ideas", "priority_test.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type")?.value ?? "";
      // ar:// mirror wins — Content-Type contains the arweave gateway URI
      expect(ct).to.include("ArweavePriorityTest");
      expect(ct).to.not.include("QmPriorityTest");
    });

    it("Should skip a revoked mirror and return 404 when it was the only mirror", async function () {
      const fileAnchorUID = await createFileAnchor(ideasUID, "revoked_mirror.txt");
      const dataUID = await createData("revoked-mirror-content");
      await addProperty(dataUID, "contentType", "text/plain");
      const mirrorUID = await addMirror(dataUID, ipfsTransportUID, "ipfs://QmRevoked");
      await pinAtPath(dataUID, fileAnchorUID);

      // Verify it serves before revocation
      const [statusBefore] = await router.request(["ideas", "revoked_mirror.txt"], ownerParams());
      expect(statusBefore).to.equal(200);

      // Revoke the mirror
      await eas.revoke({ schema: mirrorSchemaUID, data: { uid: mirrorUID, value: 0n } });

      // After revocation, the mirror is skipped — no valid mirrors remain → 404
      const [statusAfter, bodyAfter] = await router.request(["ideas", "revoked_mirror.txt"], ownerParams());
      expect(statusAfter).to.equal(404);
      expect(Buffer.from(ethers.getBytes(bodyAfter)).toString()).to.include("No mirror");
    });

    it("Should prefer web3:// over ar:// (highest-priority pair)", async function () {
      // web3:// priority = 0, ar:// priority = 1 — on-chain mirror must win
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000D0");
      await setCode(targetAddress, "0x00" + Buffer.from("onchain beats arweave").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "web3_vs_ar.txt");
      const dataUID = await createData("onchain beats arweave");
      await addProperty(dataUID, "contentType", "text/plain");
      // Add ar:// first so it appears earlier in the attestation array
      await addMirror(dataUID, arweaveTransportUID, "ar://ShouldNotWin");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body] = await router.request(["ideas", "web3_vs_ar.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      // web3:// mirror is served inline — body contains the actual content
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("onchain beats arweave");
    });

    it("Should fall back to next-best mirror when highest-priority mirror is revoked", async function () {
      // web3:// mirror gets revoked → should fall back to ipfs:// (not 404)
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000D1");
      await setCode(targetAddress, "0x00" + Buffer.from("fallback content").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "fallback_mirror.txt");
      const dataUID = await createData("fallback content");
      await addProperty(dataUID, "contentType", "text/plain");
      const web3MirrorUID = await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await addMirror(dataUID, ipfsTransportUID, "ipfs://QmFallbackHash");
      await pinAtPath(dataUID, fileAnchorUID);

      // Before revocation: web3:// serves content directly
      const [statusBefore, bodyBefore] = await router.request(["ideas", "fallback_mirror.txt"], ownerParams());
      expect(statusBefore).to.equal(200);
      expect(Buffer.from(ethers.getBytes(bodyBefore)).toString()).to.equal("fallback content");

      // Revoke the web3:// mirror
      await eas.revoke({ schema: mirrorSchemaUID, data: { uid: web3MirrorUID, value: 0n } });

      // After revocation: falls back to ipfs:// (message/external-body, not 404)
      const [statusAfter, , headersAfter] = await router.request(["ideas", "fallback_mirror.txt"], ownerParams());
      expect(statusAfter).to.equal(200);
      const ct = headersAfter.find((h: any) => h.key === "Content-Type")?.value ?? "";
      expect(ct).to.include("message/external-body");
      expect(ct).to.include("QmFallbackHash");
    });

    it("Should continue past lenses with no DATA and serve from a later lens", async function () {
      // First lens has no DATA at this anchor; second lens has a file.
      // Router should skip the first and serve from the second.
      const [, , user2] = await ethers.getSigners();
      const u2Addr = await user2.getAddress();

      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000B0");
      await setCode(targetAddress, "0x00" + Buffer.from("user2 file content").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "fallthrough.txt");
      // Only user2 places a file here; owner does not
      const dataUID = await createData("user2 file content", user2);
      await addProperty(dataUID, "contentType", "text/plain", user2);
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`, user2);
      await pinAtPath(dataUID, fileAnchorUID, user2);

      // Pass owner first (has no DATA here), then user2 (has DATA) — should fall through to user2
      const noDataAddr = ownerAddr;
      const [statusCode, body] = await router.request(
        ["ideas", "fallthrough.txt"],
        [{ key: "lenses", value: `${noDataAddr},${u2Addr}` }],
      );
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("user2 file content");
    });

    it("Should return application/octet-stream when the contentType PROPERTY binding is removed", async function () {
      // Under ADR-0041, PROPERTY values are bound to the key anchor via PIN
      // (cardinality 1 — one current value per attester per key). The PROPERTY
      // attestation itself is non-revocable; removing a contentType binding
      // means revoking the PIN edge that places the PROPERTY under the key
      // anchor.
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000E0");
      await setCode(targetAddress, "0x00" + Buffer.from("no content type").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "revoked_ct.txt");
      const dataUID = await createData("no content type");
      const propUID = await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      // Sanity: text/plain before binding removal
      const [statusBefore, , headersBefore] = await router.request(["ideas", "revoked_ct.txt"], ownerParams());
      expect(statusBefore).to.equal(200);
      expect(headersBefore.find((h: any) => h.key === "Content-Type")?.value).to.equal("text/plain");

      // Look up the PIN binding and revoke it — the PROPERTY itself stays immutable.
      const ctKeyAnchor = await indexer.resolveAnchor(dataUID, "contentType", propertySchemaUID);
      const ctPinUID = activePinIndex.get(`${propUID}|${ctKeyAnchor}|${ownerAddr}`);
      if (!ctPinUID) throw new Error("contentType PIN not tracked in activePinIndex");
      await eas.revoke({ schema: pinSchemaUID, data: { uid: ctPinUID, value: 0n } });

      // After PIN revocation: no active PROPERTY value, falls back to default.
      const [statusAfter, , headersAfter] = await router.request(["ideas", "revoked_ct.txt"], ownerParams());
      expect(statusAfter).to.equal(200);
      expect(headersAfter.find((h: any) => h.key === "Content-Type")?.value).to.equal("application/octet-stream");
    });

    it("Should return 404 when the placement PIN is revoked", async function () {
      // Revoking the placement PIN clears the slot in EdgeResolver._activeBySlot.
      // The router can no longer find a DATA at the anchor → 404.
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000E1");
      await setCode(targetAddress, "0x00" + Buffer.from("tag revoked content").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "tag_revoked.txt");
      const dataUID = await createData("tag revoked content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      const placementPinUID = await pinAtPath(dataUID, fileAnchorUID);

      const [statusBefore] = await router.request(["ideas", "tag_revoked.txt"], ownerParams());
      expect(statusBefore).to.equal(200);

      // Revoke the PIN — clears the (def, attester, schema) slot in EdgeResolver
      await eas.revoke({ schema: pinSchemaUID, data: { uid: placementPinUID, value: 0n } });

      const [statusAfter] = await router.request(["ideas", "tag_revoked.txt"], ownerParams());
      expect(statusAfter).to.equal(404);
    });

    it("Should serve a web3:// mirror on-chain when its :chainId suffix matches block.chainid (ADR-0058)", async function () {
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000E2");
      await setCode(targetAddress, "0x00" + Buffer.from("chainid suffix content").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "chainid_match.txt");
      const dataUID = await createData("chainid-match-content");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}:${chainId}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body] = await router.request(["ideas", "chainid_match.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("chainid suffix content");
    });

    it("Should redirect a cross-chain web3:// mirror (:chainId != block.chainid) instead of serving wrong local bytes (ADR-0058)", async function () {
      // A mirror naming a DIFFERENT chain cannot be extcodecopy'd here; the router
      // must delegate to the client via message/external-body, NOT read whatever
      // happens to sit at that address on THIS chain.
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000E3");
      await setCode(targetAddress, "0x00" + Buffer.from("LOCAL_bytes_must_not_serve").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "chainid_cross.txt");
      const dataUID = await createData("chainid-cross-content");
      await addProperty(dataUID, "contentType", "text/plain");
      const crossUri = `web3://${targetAddress}:1`; // chain 1 (mainnet) != hardhat 31337
      await addMirror(dataUID, onchainTransportUID, crossUri);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body, headers] = await router.request(["ideas", "chainid_cross.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      expect(ethers.getBytes(body).length).to.equal(0); // redirect → empty body
      const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(ct.value).to.contain("message/external-body");
      expect(ct.value).to.contain(`URL="${crossUri}"`);
    });

    it("Should redirect (not revert) on an absurdly long :chainId suffix — overflow guard (ADR-0058)", async function () {
      // The chainId parser caps at type(uint64).max AFTER each digit, so the value
      // entering each multiply is bounded and can never overflow uint256. A 100-digit
      // suffix must degrade to a redirect (not this chain), never revert request().
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000E4");
      await setCode(targetAddress, "0x00" + Buffer.from("unused").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "chainid_overflow.txt");
      const dataUID = await createData("chainid-overflow-content");
      await addProperty(dataUID, "contentType", "text/plain");
      const overflowUri = `web3://${targetAddress}:${"9".repeat(100)}`; // >> uint64.max, >> uint256
      await addMirror(dataUID, onchainTransportUID, overflowUri);
      await pinAtPath(dataUID, fileAnchorUID);

      const [statusCode, body, headers] = await router.request(["ideas", "chainid_overflow.txt"], ownerParams());
      expect(statusCode).to.equal(200); // did NOT revert
      expect(ethers.getBytes(body).length).to.equal(0); // redirect, not local extcodecopy
      const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(ct.value).to.contain("message/external-body");
    });

    it("Should fall through a dead (no-code) same-chain web3:// mirror to a good ipfs:// mirror, not 500 (ADR-0058)", async function () {
      // Same attester has a web3:// mirror whose address has NO code (never deployed
      // / wrong chain) AND a good ipfs:// mirror. The router must skip the dead
      // top-priority mirror and serve the ipfs:// redirect (multi-mirror redundancy),
      // not 500 "Storage contract has no code".
      const deadAddr = ethers.getAddress("0x000000000000000000000000000000000000dEaD"); // no code
      const fileAnchorUID = await createFileAnchor(ideasUID, "redundant.bin");
      const dataUID = await createData("redundant-content");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${deadAddr}`); // priority 0, but dead
      await addMirror(dataUID, ipfsTransportUID, "ipfs://QmFallbackGood"); // priority 2, good
      await pinAtPath(dataUID, fileAnchorUID);

      const [status, , headers] = await router.request(["ideas", "redundant.bin"], ownerParams());
      expect(status).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(ct.value).to.contain("message/external-body");
      expect(ct.value).to.contain('URL="ipfs://QmFallbackGood"');
    });

    it("Should redirect a same-chain web3:// mirror that names a path, not serve the target's bytecode", async function () {
      // The target is a contract (say an ERC-5219 site), and the mirror names one of its
      // resources. extcodecopy would return the contract's own code as the file.
      const site = ethers.getAddress("0x00000000000000000000000000000000000000E5");
      await setCode(site, "0x00" + Buffer.from("SITE BYTECODE").toString("hex"));
      const { chainId } = await ethers.provider.getNetwork();

      const cases: [string, string][] = [
        ["path.png", `web3://${site}/logo.png`],
        ["path-chain.png", `web3://${site}:${chainId}/logo.png`],
        ["query.png", `web3://${site}?x=1`],
      ];
      for (const [name, uri] of cases) {
        const anchor = await createFileAnchor(ideasUID, name);
        const dataUID = await createData(name);
        await addProperty(dataUID, "contentType", "image/png");
        await addMirror(dataUID, onchainTransportUID, uri);
        await pinAtPath(dataUID, anchor);

        const [status, body, headers] = await router.request(["ideas", name], ownerParams());
        expect(status, uri).to.equal(200);
        expect(ethers.getBytes(body).length, uri).to.equal(0);
        const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
        expect(ct.value, uri).to.contain("message/external-body");
        expect(ct.value, uri).to.contain(`URL="${uri}"`);
      }

      // The store itself, with or without one trailing slash, is still served here.
      for (const [name, uri] of [
        ["bare.bin", `web3://${site}`],
        ["slash.bin", `web3://${site}/`],
        ["slash-chain.bin", `web3://${site}:${chainId}/`],
      ]) {
        const anchor = await createFileAnchor(ideasUID, name);
        const dataUID = await createData(name);
        await addProperty(dataUID, "contentType", "application/octet-stream");
        await addMirror(dataUID, onchainTransportUID, uri);
        await pinAtPath(dataUID, anchor);
        const [status, body] = await router.request(["ideas", name], ownerParams());
        expect(status, uri).to.equal(200);
        expect(Buffer.from(ethers.getBytes(body)).toString(), uri).to.equal("SITE BYTECODE");
      }
    });

    it("Should serve an older same-chain store before a newer cross-chain web3:// mirror", async function () {
      const local = ethers.getAddress("0x00000000000000000000000000000000000000E6");
      await setCode(local, "0x00" + Buffer.from("local bytes").toString("hex"));
      const fileAnchorUID = await createFileAnchor(ideasUID, "both-chains.txt");
      const dataUID = await createData("both-chains");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${local}`); // older
      await addMirror(dataUID, onchainTransportUID, `web3://${local}:1`); // newer, chain 1
      await pinAtPath(dataUID, fileAnchorUID);

      // Before: the newest web3:// won outright, so this was an empty redirect to chain 1.
      const [status, body] = await router.request(["ideas", "both-chains.txt"], ownerParams());
      expect(status).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("local bytes");

      // With only the cross-chain mirror active, it is still the answer (a redirect).
      const onlyCross = await createFileAnchor(ideasUID, "cross-only.txt");
      const crossData = await createData("cross-only");
      await addProperty(crossData, "contentType", "text/plain");
      await addMirror(crossData, ipfsTransportUID, "ipfs://QmLowerTier");
      await addMirror(crossData, onchainTransportUID, `web3://${local}:1`);
      await pinAtPath(crossData, onlyCross);
      const [, , headers] = await router.request(["ideas", "cross-only.txt"], ownerParams());
      const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(ct.value).to.contain(`URL="web3://${local}:1"`);
    });

    it("Should keep the newest of two redirects as the fallback", async function () {
      const target = ethers.getAddress("0x00000000000000000000000000000000000000E8");
      const fileAnchorUID = await createFileAnchor(ideasUID, "two-redirects.txt");
      const dataUID = await createData("two-redirects");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${target}:1`); // older
      await addMirror(dataUID, onchainTransportUID, `web3://${target}:5`); // newer
      await pinAtPath(dataUID, fileAnchorUID);
      const [status, , headers] = await router.request(["ideas", "two-redirects.txt"], ownerParams());
      expect(status).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(ct.value).to.contain(`URL="web3://${target}:5"`);
    });

    it("Should skip a dead same-chain target that names a path, and serve a lower mirror", async function () {
      // Before: a path mirror was taken as a redirect without checking the target had code,
      // so a newer one on a dead address hid the author's working ipfs:// mirror.
      const dead = ethers.getAddress("0x000000000000000000000000000000000000dEaD");
      const { chainId } = await ethers.provider.getNetwork();
      for (const [name, uri] of [
        ["dead-path.png", `web3://${dead}/logo.png`],
        ["dead-path-chain.png", `web3://${dead}:${chainId}/logo.png`],
        ["dead-query.png", `web3://${dead}?x=1`],
      ]) {
        const anchor = await createFileAnchor(ideasUID, name);
        const dataUID = await createData(name);
        await addProperty(dataUID, "contentType", "image/png");
        await addMirror(dataUID, ipfsTransportUID, "ipfs://QmStillHere"); // older, lower tier
        await addMirror(dataUID, onchainTransportUID, uri); // newer, top tier, dead
        await pinAtPath(dataUID, anchor);
        const [status, , headers] = await router.request(["ideas", name], ownerParams());
        expect(status, uri).to.equal(200);
        const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
        expect(ct.value, uri).to.contain('URL="ipfs://QmStillHere"');
      }

      // A dead path target on ANOTHER chain is not checked here: it stays the redirect.
      const crossAnchor = await createFileAnchor(ideasUID, "dead-path-other-chain.png");
      const crossData = await createData("dead-path-other-chain");
      await addProperty(crossData, "contentType", "image/png");
      await addMirror(crossData, ipfsTransportUID, "ipfs://QmStillHere");
      await addMirror(crossData, onchainTransportUID, `web3://${dead}:1/logo.png`);
      await pinAtPath(crossData, crossAnchor);
      const [, , crossHeaders] = await router.request(["ideas", "dead-path-other-chain.png"], ownerParams());
      const crossCt = crossHeaders.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(crossCt.value).to.contain(`URL="web3://${dead}:1/logo.png"`);
    });

    it("Should read the store itself when other bytes trail its address (ADR-0058 decision 5)", async function () {
      // Only `/` or `?` followed by at least one byte is a path or query. Before, any trailing
      // bytes but a lone `/` turned a malformed mirror into a redirect.
      const store = ethers.getAddress("0x00000000000000000000000000000000000000E9");
      await setCode(store, "0x00" + Buffer.from("STORE BYTES").toString("hex"));
      const { chainId } = await ethers.provider.getNetwork();
      const local: [string, string][] = [
        ["trail-hex.bin", `web3://${store}ab`],
        ["trail-colon.bin", `web3://${store}:abc`],
        ["trail-hash.bin", `web3://${store}#f`],
        ["trail-q.bin", `web3://${store}?`],
        ["trail-chain-q.bin", `web3://${store}:${chainId}?`],
      ];
      for (const [name, uri] of local) {
        const anchor = await createFileAnchor(ideasUID, name);
        const dataUID = await createData(name);
        await addProperty(dataUID, "contentType", "application/octet-stream");
        await addMirror(dataUID, onchainTransportUID, uri);
        await pinAtPath(dataUID, anchor);
        const [status, body] = await router.request(["ideas", name], ownerParams());
        expect(status, uri).to.equal(200);
        expect(Buffer.from(ethers.getBytes(body)).toString(), uri).to.equal("STORE BYTES");
      }

      // Two slashes are a path ("/" then "/"), so that one is a redirect.
      const slashes = await createFileAnchor(ideasUID, "trail-slashes.bin");
      const slashesData = await createData("trail-slashes");
      await addProperty(slashesData, "contentType", "application/octet-stream");
      await addMirror(slashesData, onchainTransportUID, `web3://${store}//`);
      await pinAtPath(slashesData, slashes);
      const [status, body, headers] = await router.request(["ideas", "trail-slashes.bin"], ownerParams());
      expect(status).to.equal(200);
      expect(ethers.getBytes(body).length).to.equal(0);
      const ct = headers.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(ct.value).to.contain(`URL="web3://${store}//"`);
    });

    it("Should redirect a path without 0x, and skip a bare address without 0x as malformed", async function () {
      const site = ethers.getAddress("0x00000000000000000000000000000000000000EA");
      await setCode(site, "0x00" + Buffer.from("SITE NO 0X").toString("hex"));
      const hex = site.slice(2);

      const pathAnchor = await createFileAnchor(ideasUID, "no0x-path.png");
      const pathData = await createData("no0x-path");
      await addProperty(pathData, "contentType", "image/png");
      await addMirror(pathData, onchainTransportUID, `web3://${hex}/a`); // 49 bytes
      await pinAtPath(pathData, pathAnchor);
      const [, pathBody, pathHeaders] = await router.request(["ideas", "no0x-path.png"], ownerParams());
      expect(ethers.getBytes(pathBody).length).to.equal(0);
      const pathCt = pathHeaders.find((h: any) => h.key === "Content-Type"); // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(pathCt.value).to.contain(`URL="web3://${hex}/a"`);

      // Under 49 bytes the address can't be read: the mirror is skipped like any malformed one
      // (with no other mirror, that is the existing 500).
      for (const [name, uri] of [
        ["no0x-bare.bin", `web3://${hex}`],
        ["no0x-slash.bin", `web3://${hex}/`],
      ]) {
        const anchor = await createFileAnchor(ideasUID, name);
        const dataUID = await createData(name);
        await addProperty(dataUID, "contentType", "application/octet-stream");
        await addMirror(dataUID, onchainTransportUID, uri);
        await pinAtPath(dataUID, anchor);
        const [status, body] = await router.request(["ideas", name], ownerParams());
        expect(status, uri).to.equal(500);
        expect(Buffer.from(ethers.getBytes(body)).toString(), uri).to.equal("Stored mirror URI is invalid");
      }
    });

    it("Should answer 500, not revert, when a store's chunkAddress() word has dirty upper bytes", async function () {
      // Answers every call with one 32-byte word: chunkCount() reads it as a huge count,
      // and chunkAddress(0) as an address with bits above 160 set.
      const word = "ff".repeat(12) + "00".repeat(19) + "61";
      const store = ethers.getAddress("0x00000000000000000000000000000000000000E7");
      await setCode(store, "0x7f" + word + "600052" + "60206000f3");

      const fileAnchorUID = await createFileAnchor(ideasUID, "dirty-word.bin");
      const dataUID = await createData("dirty-word");
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${store}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [status, body] = await router.request(["ideas", "dirty-word.bin"], ownerParams());
      expect(status).to.equal(500);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("Chunk reading failed");
    });

    it("Should pick the DATA with the highest attestation timestamp when multiple are active", async function () {
      // Two DATAs placed at the same anchor by the same attester — newest timestamp wins.
      const addr1 = ethers.getAddress("0x00000000000000000000000000000000000000C0");
      const addr2 = ethers.getAddress("0x00000000000000000000000000000000000000C1");
      await setCode(addr1, "0x00" + Buffer.from("version 1").toString("hex"));
      await setCode(addr2, "0x00" + Buffer.from("version 2").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "versioned.txt");

      // Create two DATAs and place both at the same anchor (unusual but valid)
      const dataUID1 = await createData("version 1");
      await addProperty(dataUID1, "contentType", "text/plain");
      await addMirror(dataUID1, onchainTransportUID, `web3://${addr1}`);
      await pinAtPath(dataUID1, fileAnchorUID);

      const dataUID2 = await createData("version 2");
      await addProperty(dataUID2, "contentType", "text/plain");
      await addMirror(dataUID2, onchainTransportUID, `web3://${addr2}`);
      await pinAtPath(dataUID2, fileAnchorUID);

      // dataUID2 was attested after dataUID1 → higher timestamp → should be served
      const [statusCode, body] = await router.request(["ideas", "versioned.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("version 2");
    });

    it("Should serve the latest contentType when an attester re-binds the PROPERTY value under the same key anchor", async function () {
      // ADR-0041: PROPERTY values are bound via PIN (cardinality 1) under a key
      // anchor. Re-binding the same key with a new PROPERTY UID supersedes the
      // prior PIN in O(1) at the EdgeResolver level — _activeBySlot[def][attester][schema]
      // holds exactly the latest binding. No newest-by-time scan required; no stale
      // entry left behind to leak.
      const targetAddress = ethers.getAddress("0x00000000000000000000000000000000000000E3");
      await setCode(targetAddress, "0x00" + Buffer.from("content with updated mime").toString("hex"));

      const fileAnchorUID = await createFileAnchor(ideasUID, "updated_ct.bin");
      const dataUID = await createData("content with updated mime");

      // First binding: application/octet-stream.
      await addProperty(dataUID, "contentType", "application/octet-stream");
      await addMirror(dataUID, onchainTransportUID, `web3://${targetAddress}`);
      await pinAtPath(dataUID, fileAnchorUID);

      // Sanity: the first binding is what the router sees.
      const [status1, , headers1] = await router.request(["ideas", "updated_ct.bin"], ownerParams());
      expect(status1).to.equal(200);
      expect(headers1.find((h: any) => h.key === "Content-Type")?.value).to.equal("application/octet-stream");

      // Re-bind from the SAME attester to a new PROPERTY UID. addProperty issues a
      // new PIN at (def=keyAnchor, attester, schema=PROPERTY) — the prior PIN is
      // superseded in EdgeResolver._activeBySlot. No revoke needed.
      await addProperty(dataUID, "contentType", "image/png");

      // Router reads the now-active PIN target via getActivePinTarget — returns image/png.
      const [status2, , headers2] = await router.request(["ideas", "updated_ct.bin"], ownerParams());
      expect(status2).to.equal(200);
      expect(headers2.find((h: any) => h.key === "Content-Type")?.value).to.equal("image/png");
    });
  });

  // ADR-0033: top-level URL segment can be Address / Schema / Attestation / Anchor
  describe("Container flavors (ADR-0033)", function () {
    /** Create an anchor whose parent is an Ethereum address (refUID=0, recipient=addr). */
    async function createAnchorUnderAddress(parentAddr: string, name: string, schema: string): Promise<string> {
      return getUID(
        await (
          await eas.attest({
            schema: anchorSchemaUID,
            data: {
              recipient: parentAddr,
              expirationTime: NO_EXPIRATION,
              revocable: false,
              refUID: ZERO_BYTES32,
              data: enc.encode(["string", "bytes32"], [name, schema]),
              value: 0n,
            },
          })
        ).wait(),
      );
    }

    /** Create an anchor whose parent is an arbitrary bytes32 (schema UID, attestation UID, etc). */
    async function createAnchorUnderBytes32(parentUID: string, name: string, schema: string): Promise<string> {
      return getUID(
        await (
          await eas.attest({
            schema: anchorSchemaUID,
            data: {
              recipient: ZeroAddress,
              expirationTime: NO_EXPIRATION,
              revocable: false,
              refUID: parentUID,
              data: enc.encode(["string", "bytes32"], [name, schema]),
              value: 0n,
            },
          })
        ).wait(),
      );
    }

    it("Should resolve a file under an address container (/0x…/memes/cat.jpg)", async function () {
      const memesAnchor = await createAnchorUnderAddress(ownerAddr, "memes", ZERO_BYTES32);
      const catAnchor = await createAnchorUnderBytes32(memesAnchor, "cat.jpg", dataSchemaUID);

      const targetAddr = ethers.getAddress("0x00000000000000000000000000000000000000D0");
      await uploadOnchain("cat picture", "image/jpeg", targetAddr, catAnchor);

      const [statusCode, body, headers] = await router.request([ownerAddr, "memes", "cat.jpg"], ownerParams());
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("cat picture");
      const ct = headers.find((h: any) => h.key === "Content-Type");
      expect(ct?.value).to.equal("image/jpeg");
    });

    it("Should 404 for an address container with no anchors underneath", async function () {
      const emptyAddr = "0x00000000000000000000000000000000DeaDBeef";
      const [statusCode] = await router.request([emptyAddr, "missing"], ownerParams());
      expect(statusCode).to.equal(404);
    });

    it("Should default lenses to [caller, addr] when browsing an address with no ?lenses=", async function () {
      // User1 attests a DATA at `/ownerAddr/onlyuser1.txt` — but queries come from owner (caller).
      // With `[caller, addr]` default, owner sees the file because user1's TAG falls back to addr side.
      // Wait — actually default is [caller, segmentAddr]. Here caller=owner, segmentAddr=ownerAddr (same).
      // Use a different segmentAddr with content attested by that address (user1).
      const segAddr = await _user1.getAddress();
      const fileAnchor = await createAnchorUnderAddress(segAddr, "hello.txt", dataSchemaUID);

      const codeAddr = ethers.getAddress("0x00000000000000000000000000000000000000E0");
      await setCode(codeAddr, "0x00" + Buffer.from("hi from user1").toString("hex"));

      // user1 creates DATA + mirror + tag, NOT owner.
      const dataUID = await createData("hi from user1", _user1);
      await addProperty(dataUID, "contentType", "text/plain", _user1);
      await addMirror(dataUID, onchainTransportUID, `web3://${codeAddr}`, _user1);
      await pinAtPath(dataUID, fileAnchor, _user1);

      // No ?lenses= passed — router should auto-default to [caller, segAddr].
      // caller comes from msg.sender (owner calling via ethers), but eth_call from owner sets msg.sender=owner.
      // The fallback [caller, segAddr] will try owner first (no match), then segAddr (=user1, match).
      const [statusCode, body] = await router.request([segAddr, "hello.txt"], []);
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("hi from user1");
    });

    it("Should explicit ?lenses= override address-default", async function () {
      const segAddr = await _user1.getAddress();
      const fileAnchor = await createAnchorUnderAddress(segAddr, "onlyuser1.txt", dataSchemaUID);

      const codeAddr = ethers.getAddress("0x00000000000000000000000000000000000000E1");
      await setCode(codeAddr, "0x00" + Buffer.from("from user1").toString("hex"));
      const dataUID = await createData("from user1", _user1);
      await addProperty(dataUID, "contentType", "text/plain", _user1);
      await addMirror(dataUID, onchainTransportUID, `web3://${codeAddr}`, _user1);
      await pinAtPath(dataUID, fileAnchor, _user1);

      // Explicit lenses=owner (no match) should 404 — the default-[caller, segAddr] doesn't apply.
      const [statusCode] = await router.request([segAddr, "onlyuser1.txt"], [{ key: "lenses", value: ownerAddr }]);
      expect(statusCode).to.equal(404);
    });

    it("Should return 200 / application/json for a bare schema container UID", async function () {
      const [statusCode, body, headers] = await router.request([dataSchemaUID], []);
      expect(statusCode).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type");
      expect(ct?.value).to.equal("application/json");
      const json = JSON.parse(Buffer.from(ethers.getBytes(body)).toString());
      expect(json.uid.toLowerCase()).to.equal(dataSchemaUID.toLowerCase());
      expect(json.schema).to.equal(""); // DATA is an empty schema — pure identity (ADR-0049)
      expect(json.revocable).to.equal(false);
    });

    it("Should return 200 / application/json for a bare attestation container UID", async function () {
      // rootUID is an anchor attestation — use it as the attestation UID to resolve.
      // Classification: schemaRegistry miss (it's an attestation, not a schema), EAS hit → Attestation flavor.
      const [statusCode, body, headers] = await router.request([rootUID], []);
      expect(statusCode).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type");
      expect(ct?.value).to.equal("application/json");
      const json = JSON.parse(Buffer.from(ethers.getBytes(body)).toString());
      expect(json.uid.toLowerCase()).to.equal(rootUID.toLowerCase());
      expect(json.schema.toLowerCase()).to.equal(anchorSchemaUID.toLowerCase());
      expect(json.attester.toLowerCase()).to.equal(ownerAddr.toLowerCase());
    });

    it("Should serve a DATA tagged directly at a schema UID (no anchor in path)", async function () {
      // Schema sub-anchors can't exist (EAS rejects refUID=schemaUID since it's not an attestation),
      // but a TAG can place a DATA directly at a schema UID via definition=schemaUID. The router's
      // _findDataAtPath calls edgeResolver.getActivePinTarget(targetAnchor=schemaUID, …)
      // which resolves the TAG and returns the DATA. This is how files "live at" a schema container.
      const codeAddr = ethers.getAddress("0x00000000000000000000000000000000000000F0");
      await setCode(codeAddr, "0x00" + Buffer.from("tagged at schema").toString("hex"));

      const dataUID = await createData("tagged at schema");
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, onchainTransportUID, `web3://${codeAddr}`);
      // Place DATA directly at the schema UID via PIN (definition = schemaUID, cardinality 1).
      await pinAtPath(dataUID, dataSchemaUID);

      const [statusCode, body] = await router.request([dataSchemaUID], ownerParams());
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("tagged at schema");
    });

    it("Should 404 for sub-paths under a bare schema UID (EAS blocks refUID=schemaUID)", async function () {
      // Creating an anchor with refUID=schemaUID reverts in EAS (NotFound — refUID must be a
      // valid attestation UID, and schemas are separate from attestations). The UI uses
      // /schemas/<name>/ alias anchors instead, which have a real anchor parent.
      const [statusCode] = await router.request([dataSchemaUID, "nonexistent"], []);
      expect(statusCode).to.equal(404);
    });

    it("Should resolve a file under an attestation container (/attUID/foo)", async function () {
      // ideasUID is an attestation (an anchor); create a sub-anchor under it via refUID.
      const fooAnchor = await createAnchorUnderBytes32(ideasUID, "attfoo.txt", dataSchemaUID);

      // Wait — ideasUID is already an anchor whose parent is root. The sub-anchor would be a
      // duplicate registration collision at _nameToAnchor[ideasUID]["attfoo.txt"][dataSchemaUID].
      // Use a different sub-name unique to this test.
      // (The above already uses "attfoo.txt" — fine, it's unique.)

      const codeAddr = ethers.getAddress("0x00000000000000000000000000000000000000F1");
      await uploadOnchain("attestation-scoped file", "text/plain", codeAddr, fooAnchor);

      // Classification: bytes32 → schema miss → EAS hit → Attestation flavor.
      const [statusCode, body] = await router.request([ideasUID, "attfoo.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("attestation-scoped file");
    });

    it("Should preserve anchor-name resolution (regression: /ideas/file still works)", async function () {
      const fileAnchor = await createFileAnchor(ideasUID, "regression.txt");
      const codeAddr = ethers.getAddress("0x00000000000000000000000000000000000000F2");
      await uploadOnchain("anchor-name regression", "text/plain", codeAddr, fileAnchor);

      const [statusCode, body] = await router.request(["ideas", "regression.txt"], ownerParams());
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("anchor-name regression");
    });

    it("Should 404 without reverting on malformed top-level segments", async function () {
      // 63 hex chars (one short of bytes32) — classifies as Anchor (name), resolvePath misses.
      const short63 = "0x" + "a".repeat(63);
      const [statusCode1] = await router.request([short63], []);
      expect(statusCode1).to.equal(404);

      // 39 hex chars (one short of address) — classifies as Anchor (name), resolvePath misses.
      const short39 = "0x" + "b".repeat(39);
      const [statusCode2] = await router.request([short39], []);
      expect(statusCode2).to.equal(404);

      // Contains non-hex chars at position expected to be hex — classifies as Anchor.
      const nonhex = "0xZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ";
      const [statusCode3] = await router.request([nonhex], []);
      expect(statusCode3).to.equal(404);

      // 65 hex chars — not 40, not 64; _effectiveHexLength is 65, falls back to Anchor.
      const over65 = "0x" + "c".repeat(65);
      const [statusCode4] = await router.request([over65], []);
      expect(statusCode4).to.equal(404);

      // 64 hex chars but with a trailing non-hex char — effective hex length is 64 up to the
      // bad char, but a non-whitespace tail makes _effectiveHexLength return 0. Falls back to Anchor.
      const tailBad = "0x" + "a".repeat(64) + "!";
      const [statusCode5] = await router.request([tailBad], []);
      expect(statusCode5).to.equal(404);
    });

    it("Should accept a 64-hex schema UID with no 0x prefix (JSON fallback)", async function () {
      // _parseBytes32 and _effectiveHexLength both tolerate a missing 0x prefix.
      const noPrefix = dataSchemaUID.slice(2); // strip "0x"
      expect(noPrefix.length).to.equal(64);
      const [statusCode, , headers] = await router.request([noPrefix], []);
      expect(statusCode).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type");
      expect(ct?.value).to.equal("application/json");
    });

    it("Should JSON-fallback at uppercase schema UID when no alias anchor exists", async function () {
      // No alias anchor is seeded in this beforeEach — uppercase hex should still classify as
      // Schema (registration lookup is case-insensitive at the bytes32 level) and JSON-fallback.
      const upper = "0x" + dataSchemaUID.slice(2).toUpperCase();
      const [statusCode, body, headers] = await router.request([upper], []);
      expect(statusCode).to.equal(200);
      const ct = headers.find((h: any) => h.key === "Content-Type");
      expect(ct?.value).to.equal("application/json");
      const json = JSON.parse(Buffer.from(ethers.getBytes(body)).toString());
      expect(json.uid.toLowerCase()).to.equal(dataSchemaUID.toLowerCase());
    });

    it("Should dedupe when caller == segmentAddr on address-container default lenses", async function () {
      // Default lenses for address containers is [caller, segmentAddr]. When they match,
      // the duplicate must be collapsed so the attester is not scanned twice.
      const fileAnchor = await createAnchorUnderAddress(ownerAddr, "self.txt", dataSchemaUID);
      const codeAddr = ethers.getAddress("0x00000000000000000000000000000000000000E4");
      await uploadOnchain("self-file", "text/plain", codeAddr, fileAnchor);

      // caller (eth_call sender) == owner; segmentAddr == ownerAddr → dedup → [ownerAddr].
      const [statusCode, body] = await router.request([ownerAddr, "self.txt"], []);
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("self-file");
    });

    it("address-container browse with no ?lenses= consults the system tail (ADR-0039/0053)", async function () {
      // The fix under test: address-container default lenses are now [caller, segmentAddr, system].
      // The main fixture router has systemAccount=0 → _systemLens() collapses onto indexer.DEPLOYER()
      // (= owner), hiding the tail. Deploy a SECOND router with _user2 as a DISTINCT systemAccount so
      // the tail is genuinely exercised.
      const RouterFactory = await ethers.getContractFactory("EFSRouter");
      const router2 = await RouterFactory.deploy(
        await indexer.getAddress(),
        await eas.getAddress(),
        await edgeResolver.getAddress(),
        await registry.getAddress(),
        dataSchemaUID,
        await _user2.getAddress(), // distinct systemAccount — not owner, not the segment address
        ethers.ZeroAddress, // ADR-0055 whiteoutResolver: disabled (positive-path-only suite)
      );
      await router2.waitForDeployment();

      // Address container = user1's address; neither caller (owner) nor segmentAddr (user1) has content
      // here — only _user2 (the system) does.
      const segAddr = await _user1.getAddress();
      const fileAnchor = await createAnchorUnderAddress(segAddr, "sys.txt", dataSchemaUID);
      const codeAddr = ethers.getAddress("0x0000000000000000000000000000000000000DE0");
      await setCode(codeAddr, "0x00" + Buffer.from("from system").toString("hex"));
      const dataUID = await createData("from system", _user2);
      await addProperty(dataUID, "contentType", "text/plain", _user2);
      await addMirror(dataUID, onchainTransportUID, `web3://${codeAddr}`, _user2);
      await pinAtPath(dataUID, fileAnchor, _user2);

      // router2 default lenses = [owner, user1, _user2]: owner→none, user1→none, _user2(system)→hit.
      const [statusCode, body] = await router2.request([segAddr, "sys.txt"], []);
      expect(statusCode).to.equal(200);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("from system");

      // The main router (systemAccount=0 → system collapses to owner) resolves [owner, user1, owner]:
      // nothing matches → 404. This is the pre-fix behavior — proves the system tail is load-bearing.
      const [statusCode2] = await router.request([segAddr, "sys.txt"], []);
      expect(statusCode2).to.equal(404);
    });

    // ADR-0033 §2: schema & attestation URLs prefer the alias anchor at root
    // (name = UID in lowercase 0x-hex) over the raw UID for directory walks.
    describe("Alias anchors (ADR-0033 §2)", function () {
      it("Should walk via the alias anchor when /<schemaUID>/sub exists under the alias", async function () {
        // Seed an alias anchor at root whose NAME is the schema UID (lowercase hex).
        const aliasName = dataSchemaUID.toLowerCase();
        const aliasUID = await createFolder(rootUID, aliasName);
        // Place a sub-anchor under the alias and a file under that.
        const subAnchor = await createFolder(aliasUID, "notes");
        const fileAnchor = await createFileAnchor(subAnchor, "a.txt");

        const codeAddr = ethers.getAddress("0x0000000000000000000000000000000000000A01");
        await uploadOnchain("alias walk", "text/plain", codeAddr, fileAnchor);

        const [statusCode, body] = await router.request([dataSchemaUID, "notes", "a.txt"], ownerParams());
        expect(statusCode).to.equal(200);
        expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("alias walk");
      });

      it("Should match alias anchor when URL uses uppercase hex for the UID", async function () {
        // Store alias in canonical lowercase form.
        const aliasName = dataSchemaUID.toLowerCase();
        const aliasUID = await createFolder(rootUID, aliasName);
        const fileAnchor = await createFileAnchor(aliasUID, "u.txt");

        const codeAddr = ethers.getAddress("0x0000000000000000000000000000000000000A02");
        await uploadOnchain("case-insensitive", "text/plain", codeAddr, fileAnchor);

        // User types uppercase variant — router must lowercase before name lookup.
        const upper = "0x" + dataSchemaUID.slice(2).toUpperCase();
        const [statusCode, body] = await router.request([upper, "u.txt"], ownerParams());
        expect(statusCode).to.equal(200);
        expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("case-insensitive");
      });

      it("Should match alias anchor when URL uses uppercase 0X prefix", async function () {
        // The top-level classifier accepts both `0x` and `0X`. Alias anchors are
        // stored with lowercase `0x`, so `_lowercaseHex` must also lowercase the
        // `X` — otherwise `0X<hex>` URLs miss the alias even when their UID
        // parsed correctly.
        const aliasName = dataSchemaUID.toLowerCase();
        const aliasUID = await createFolder(rootUID, aliasName);
        const fileAnchor = await createFileAnchor(aliasUID, "p.txt");

        const codeAddr = ethers.getAddress("0x0000000000000000000000000000000000000A04");
        await uploadOnchain("uppercase-prefix", "text/plain", codeAddr, fileAnchor);

        // Uppercase prefix, lowercase digits — exercises the X→x path specifically.
        const upperPrefix = "0X" + dataSchemaUID.slice(2);
        const [statusCode, body] = await router.request([upperPrefix, "p.txt"], ownerParams());
        expect(statusCode).to.equal(200);
        expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("uppercase-prefix");
      });

      it("Should fall through to raw-info JSON at /<schemaUID> when alias has no DATA", async function () {
        // Alias anchor exists but no TAG/DATA under it. Router still returns raw schema JSON.
        const aliasName = dataSchemaUID.toLowerCase();
        await createFolder(rootUID, aliasName);

        const [statusCode, , headers] = await router.request([dataSchemaUID], []);
        expect(statusCode).to.equal(200);
        const ct = headers.find((h: any) => h.key === "Content-Type");
        expect(ct?.value).to.equal("application/json");
      });

      it("Should serve DATA tagged at the alias anchor itself (`/<schemaUID>` single-segment)", async function () {
        const aliasName = dataSchemaUID.toLowerCase();
        const aliasUID = await createFolder(rootUID, aliasName);

        const codeAddr = ethers.getAddress("0x0000000000000000000000000000000000000A03");
        await uploadOnchain("alias root data", "text/plain", codeAddr, aliasUID);

        // Single-segment URL hits the alias directly — TAG at alias resolves, no JSON fallback.
        const [statusCode, body, headers] = await router.request([dataSchemaUID], ownerParams());
        expect(statusCode).to.equal(200);
        const ct = headers.find((h: any) => h.key === "Content-Type");
        expect(ct?.value).to.equal("text/plain");
        expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal("alias root data");
      });
    });
  });
  // Generic web3:// clients (web3protocol-js, w3link, eth.limo) percent-DECODE each path segment
  // before calling request(), so the router must re-encode to EFSIndexer's canonical anchor-name
  // form (specs/02 §Canonical anchor-name encoding) or names with reserved bytes 404 (issue #34).
  describe("Decoded path segments (canonical re-encoding, #34)", function () {
    // Mirror of specs/02: escape exactly the reserved set (C0, DEL, space, `%`, and
    // `" # & / : = ? @ [ \ ] ^ ` { | }`) with UPPERCASE hex; every other byte stays literal.
    const RESERVED = new Set([
      0x20, 0x22, 0x23, 0x25, 0x26, 0x2f, 0x3a, 0x3d, 0x3f, 0x40, 0x5b, 0x5c, 0x5d, 0x5e, 0x60, 0x7b, 0x7c, 0x7d,
    ]);
    const isReserved = (b: number) => b < 0x20 || b === 0x7f || RESERVED.has(b);
    const canonical = (human: string): string => {
      let out = "";
      for (const b of Buffer.from(human, "utf8")) {
        out += isReserved(b) ? "%" + b.toString(16).toUpperCase().padStart(2, "0") : String.fromCharCode(b);
      }
      // Re-read as latin1 → utf8 so multi-byte UTF-8 survives the byte loop above.
      return Buffer.from(out, "latin1").toString("utf8");
    };
    const NOT_FOUND_PATH = "Not Found: Path does not exist";

    async function placeFile(parentUID: string, storedName: string, content: string): Promise<void> {
      const fileAnchorUID = await createFileAnchor(parentUID, storedName);
      const dataUID = await createData(content);
      await addProperty(dataUID, "contentType", "text/plain");
      await addMirror(dataUID, ipfsTransportUID, `ipfs://${content}`);
      await pinAtPath(dataUID, fileAnchorUID);
    }

    it("resolves a decoded name with spaces (what a generic web3:// client sends)", async function () {
      await placeFile(ideasUID, canonical("my notes.txt"), "QmSpaces");
      const [status, , headers] = await router.request(["ideas", "my notes.txt"], ownerParams());
      expect(status).to.equal(200);
      expect(headers.find((h: any) => h.key === "Content-Type")?.value).to.include('URL="ipfs://QmSpaces"');
    });

    it("still resolves an already-canonical segment (explorer/SDK callers) — idempotent", async function () {
      await placeFile(ideasUID, canonical("my notes.txt"), "QmSpaces");
      const [status] = await router.request(["ideas", "my%20notes.txt"], ownerParams());
      expect(status).to.equal(200);
    });

    it("re-encodes reserved bytes in intermediate folder segments too", async function () {
      const folderUID = await createFolder(ideasUID, canonical("Q&A: Episode 5"));
      await placeFile(folderUID, canonical("show notes #1.md"), "QmFolder");
      const [status] = await router.request(["ideas", "Q&A: Episode 5", "show notes #1.md"], ownerParams());
      expect(status).to.equal(200);
    });

    it("treats a `%` that is not a canonical escape as a literal percent", async function () {
      // "100%" and the literal text "a%2fb" (lowercase hex — never a canonical escape) are
      // stored with their `%` escaped as %25.
      await placeFile(ideasUID, canonical("100%"), "QmPercent");
      await placeFile(ideasUID, canonical("a%2fb"), "QmLowerHex");
      expect((await router.request(["ideas", "100%"], ownerParams()))[0]).to.equal(200);
      expect((await router.request(["ideas", "a%2fb"], ownerParams()))[0]).to.equal(200);
    });

    it("treats an over-escape of an unreserved byte (`%41`) as literal text, not `A`", async function () {
      await placeFile(ideasUID, "A.txt", "QmPlainA");
      const [status, body] = await router.request(["ideas", "%41.txt"], ownerParams());
      expect(status).to.equal(404);
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal(NOT_FOUND_PATH);
    });

    it("agrees with EFSIndexer's canonical form for every ASCII byte and a UTF-8 name", async function () {
      // One folder per byte: EFSIndexer must ACCEPT the canonical name (proving the encoder here
      // matches the kernel), and the router must find it from the DECODED name. A found folder
      // with no file reports "No data attached"; a miss reports "Path does not exist".
      const samples: string[] = [];
      for (let b = 0x00; b <= 0x7f; b++) samples.push(`x${String.fromCharCode(b)}y`);
      samples.push("café ☕");
      for (const human of samples) {
        await createFolder(ideasUID, canonical(human));
        const [status, body] = await router.request(["ideas", human], ownerParams());
        expect(status, `byte ${JSON.stringify(human)}`).to.equal(404);
        expect(Buffer.from(ethers.getBytes(body)).toString(), `byte ${JSON.stringify(human)}`).to.not.equal(
          NOT_FOUND_PATH,
        );
      }
    });

    // Normative conformance vectors for the canonical anchor-name encoding (specs/02). THIS repo holds
    // the canonical copy — edit it here. efs-project/sdk keeps a byte-identical copy that its CI checks
    // against contracts main, and tests its encoder (`names/segment.ts`) against the same cases.
    describe("shared anchor-name vectors (SDK golden file)", function () {
      type Accept = { input: string; canonical: string; decodedUrlReachable: boolean; note?: string };
      type Reject = { canonical: string; reason: string };
      const vectors = JSON.parse(
        fs.readFileSync(path.join(__dirname, "fixtures", "anchor-names.vectors.json"), "utf8"),
      ) as { version: number; accept: Accept[]; reject: Reject[]; sdkOnlyReject: Reject[] };

      it("is the format this test understands", function () {
        expect(vectors.version).to.equal(1);
      });

      it("accept: EFSIndexer accepts `canonical`; the router finds it canonical and, when reachable, decoded", async function () {
        // Each vector gets its own parent folder, so a decoded lookup can only hit this vector's anchor.
        for (const [i, v] of vectors.accept.entries()) {
          const label = `accept[${i}] ${JSON.stringify(v.input)}`;
          const parentUID = await createFolder(ideasUID, `vec${i}`);
          await createFolder(parentUID, v.canonical);

          const [, canonBody] = await router.request(["ideas", `vec${i}`, v.canonical], ownerParams());
          expect(Buffer.from(ethers.getBytes(canonBody)).toString(), `${label} (canonical)`).to.not.equal(
            NOT_FOUND_PATH,
          );

          const [, decBody] = await router.request(
            ["ideas", `vec${i}`, decodeURIComponent(v.canonical)],
            ownerParams(),
          );
          const decodedFound = Buffer.from(ethers.getBytes(decBody)).toString() !== NOT_FOUND_PATH;
          expect(decodedFound, `${label} (decoded)`).to.equal(v.decodedUrlReachable);
        }
      });

      it("reject: EFSIndexer refuses every `canonical`", async function () {
        for (const [i, v] of vectors.reject.entries()) {
          await expect(createFolder(ideasUID, v.canonical), `reject[${i}] ${v.reason}`).to.be.reverted;
        }
      });

      it("sdkOnlyReject: EFSIndexer accepts non-NFC names (it cannot check NFC — the writer must)", async function () {
        for (const v of vectors.sdkOnlyReject) {
          await createFolder(ideasUID, v.canonical);
        }
      });
    });

    it("a literal escape in a human name is reached only via its doubly-encoded URL (specs/02)", async function () {
      await placeFile(ideasUID, canonical("50 off"), "QmFiftyOff"); // stored `50%20off`
      await placeFile(ideasUID, canonical("50%20off"), "QmLiteral"); // stored `50%2520off`
      const ext = async (seg: string) =>
        (await router.request(["ideas", seg], ownerParams()))[2].find((h: any) => h.key === "Content-Type")?.value;
      // `…/50%2520off` decodes to `50%20off`, which stays an escape → the file named `50 off`.
      expect(await ext("50%20off")).to.include('URL="ipfs://QmFiftyOff"');
      // `…/50%252520off` decodes to `50%2520off` (already canonical) → the file named `50%20off`.
      expect(await ext("50%2520off")).to.include('URL="ipfs://QmLiteral"');
    });

    it("does not decode a still-encoded non-ASCII segment (`caf%C3%A9` is not `café`)", async function () {
      // Conforming web3:// clients decode before calling request(); a raw `%C3` is not a canonical
      // escape (0xC3 is unreserved), so it is literal text → `caf%25C3%25A9`, which doesn't exist.
      await createFolder(ideasUID, "café");
      const [, found] = await router.request(["ideas", "café"], ownerParams());
      expect(Buffer.from(ethers.getBytes(found)).toString()).to.not.equal(NOT_FOUND_PATH);
      const [, body] = await router.request(["ideas", "caf%C3%A9"], ownerParams());
      expect(Buffer.from(ethers.getBytes(body)).toString()).to.equal(NOT_FOUND_PATH);
    });

    it("keeps the next-chunk URL round-trippable for a decoded name with spaces", async function () {
      const a0 = "0x0000000000000000000000000000000000000060";
      const a1 = "0x0000000000000000000000000000000000000061";
      await setCode(a0, "0x00" + Buffer.from("AA").toString("hex"));
      await setCode(a1, "0x00" + Buffer.from("BB").toString("hex"));
      const store = await (
        await ethers.getContractFactory("EFSBytesStore")
      ).deploy([a0, a1], "application/octet-stream");
      await store.waitForDeployment();
      const fileAnchorUID = await createFileAnchor(ideasUID, canonical("big file.bin"));
      const dataUID = await createData("chunked");
      await addMirror(dataUID, onchainTransportUID, `web3://${await store.getAddress()}`);
      await pinAtPath(dataUID, fileAnchorUID);

      const [s0, , h0] = await router.request(["ideas", "big file.bin"], [{ key: "lenses", value: ownerAddr }]);
      expect(s0).to.equal(200);
      const next = h0.find((h: any) => h.key === "web3-next-chunk")?.value as string;
      expect(next).to.equal(`/ideas/big%20file.bin?lenses=${ownerAddr}&chunk=1`);
      // The client decodes that URL back to ["ideas", "big file.bin"] and asks for chunk 1.
      const segs = next.split("?")[0].split("/").slice(1).map(decodeURIComponent);
      const [s1, b1] = await router.request(segs, [
        { key: "lenses", value: ownerAddr },
        { key: "chunk", value: "1" },
      ]);
      expect(s1).to.equal(200);
      expect(Buffer.from(ethers.getBytes(b1)).toString()).to.equal("BB");
    });
  });
});
