// @effect-diagnostics nodeBuiltinImport:off - Timeout-bound child processes contain synchronous dependency denial-of-service probes.
// agent-watermark: model=gpt-6.1-sol; effort=high; duration=18m; seat=codex; date=2026-11-13
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";
import { assert, describe, it } from "@effect/vitest";

const mobile = NodeModule.createRequire(new URL("../apps/mobile/package.json", import.meta.url));
const expo = NodeModule.createRequire(mobile.resolve("expo/package.json"));
const config = NodeModule.createRequire(expo.resolve("@expo/config"));
const cli = NodeModule.createRequire(expo.resolve("@expo/cli"));
const navigation = NodeModule.createRequire(mobile.resolve("@react-navigation/native"));
const navigationCore = NodeModule.createRequire(navigation.resolve("@react-navigation/core"));
const queryString = NodeModule.createRequire(navigationCore.resolve("query-string"));
const metroConfig = NodeModule.createRequire(expo.resolve("@expo/metro-config"));
const metro = NodeModule.createRequire(metroConfig.resolve("metro"));

type Merge = (left: object, right: object) => Record<string, unknown>;
type Decode = (input: string) => string;
type Dimensions = (input: Buffer) => { width: number; height: number };
type ParseResult = { success: boolean; error?: { issues: unknown[] } };
type Bounded = {
  max: (limit: number) => Bounded;
  length: (limit: number) => Bounded;
  size: (limit: number) => Bounded;
  safeParse: (input: unknown) => ParseResult;
  safeParseAsync: (input: unknown) => Promise<ParseResult>;
};
type ZodApi = {
  string: () => { refine: (fn: () => boolean) => unknown };
  array: (element: unknown) => Bounded;
  set: (element: unknown) => Bounded;
};

// Resolve through the actual production consumers rather than adding unrelated test dependencies.
describe("production dependency security backports", () => {
  it("keeps own __proto__ data from changing the merged object's prototype", () => {
    const merge = config("deepmerge") as Merge;
    const poisoned: object = JSON.parse('{"__proto__":{"auditInherited":true},"value":1}');
    const merged = merge(poisoned, { other: 2 });
    assert.equal(Object.getPrototypeOf(merged), Object.prototype);
    assert.equal(merged.auditInherited, undefined);
    assert.equal(Object.hasOwn(merged, "__proto__"), true);
    assert.equal(merged.value, 1);
    assert.equal(merged.other, 2);
    const nullTarget = merge(Object.create(null) as object, poisoned);
    assert.equal(Object.getPrototypeOf(nullTarget), Object.prototype);
    assert.equal(nullTarget.auditInherited, undefined);
    assert.equal(Object.hasOwn(nullTarget, "__proto__"), true);
    assert.deepEqual(merge({ nested: { a: 1 }, list: [1] }, { nested: { b: 2 }, list: [2] }), {
      nested: { a: 1, b: 2 },
      list: [1, 2],
    });
  });

  it("decodes malformed percent runs without recursion or repeated output replacement", () => {
    const modulePath = queryString.resolve("decode-uri-component");
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "-e",
        `
      const decode = require(process.argv[1]);
      decode("%E0%A4".repeat(12000));
      const distinct = Array.from({length:32000}, (_,i) => "%" + Math.floor(i/256).toString(16).padStart(2,"0") + "%" + (i%256).toString(16).padStart(2,"0") + "x").join("") + "%zz";
      decode(distinct);
    `,
        modulePath,
      ],
      { timeout: 4000, stdio: "pipe" },
    );
    const decode = queryString("decode-uri-component") as Decode;
    assert.equal(decode("hello+world%21"), "hello world!");
    assert.equal(decode("%C3%A5%zz"), "å%zz");
    assert.equal(decode("%FE%FF"), "\uFFFD\uFFFD");
    assert.equal(decode("%C2"), "\uFFFD");
    assert.equal(decode("%25%34%31%zz"), "%41%zz");
  }, 5000);

  it("rejects nonadvancing JXL and ICNS chunks while retaining the Metro image-size callable API", () => {
    const imageSize = metro("image-size") as Dimensions;
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "-e",
        `
      const assert = require("node:assert/strict");
      const imageSize = require(process.argv[1]);
      const jxl = Buffer.from("0000000c4a584c200d0a870a00000014667479706a786c20000000006a786c20000000006a786c70", "hex");
      assert.throws(() => imageSize(jxl));
      const icns = Buffer.alloc(24);
      icns.write("icns"); icns.writeUInt32BE(24, 4); icns.write("icp4", 8);
      assert.throws(() => imageSize(icns));
    `,
        metro.resolve("image-size"),
      ],
      { timeout: 4000, stdio: "pipe" },
    );
    const valid = Buffer.alloc(16);
    valid.write("icns");
    valid.writeUInt32BE(16, 4);
    valid.write("icp4", 8);
    valid.writeUInt32BE(8, 12);
    assert.equal(imageSize(valid).width, 16);
    assert.equal(imageSize(valid).height, 16);
  }, 5000);

  it("retains Xcode UUID generation, D-Bus XML parsing and Expo glob APIs", async () => {
    const plugins = NodeModule.createRequire(expo.resolve("@expo/config-plugins"));
    const xcode = plugins("xcode") as {
      project: (file: string) => { generateUuid: () => string; hash: object };
    };
    const project = xcode.project("fixture.pbxproj");
    project.hash = { project: { objects: {} } };
    assert.match(project.generateUuid(), /^[A-F0-9]{24}$/);
    const desktop = NodeModule.createRequire(
      new URL("../apps/desktop/package.json", import.meta.url),
    );
    const dbus = NodeModule.createRequire(desktop.resolve("dbus-next"));
    const xml = dbus("xml2js") as { parseStringPromise: (text: string) => Promise<unknown> };
    assert.deepEqual(
      await xml.parseStringPromise('<node name="/"><interface name="org.test"/></node>'),
      {
        node: { $: { name: "/" }, interface: [{ $: { name: "org.test" } }] },
      },
    );
    const glob = cli("glob") as {
      globSync: (pattern: string, options: { cwd: string }) => string[];
    };
    assert.deepEqual(
      glob.globSync("dependency-security.test.{ts,js}", {
        cwd: new URL(".", import.meta.url).pathname,
      }),
      ["dependency-security.test.ts"],
    );
  });

  for (const [entry, esm] of (["zod", "zod/v3", "zod/v4"] as const).flatMap(
    (entry) =>
      [
        [entry, false],
        [entry, true],
      ] as const,
  )) {
    it(`${entry} ${esm ? "ESM" : "CommonJS"} rejects oversized collections before invoking element refinements`, async () => {
      const z = (
        esm
          ? await import(NodeURL.pathToFileURL(cli.resolve(entry).replace(/\.cjs$/, ".js")).href)
          : cli(entry)
      ) as ZodApi;
      let parsed = 0;
      const element = z.string().refine(() => {
        parsed++;
        return true;
      });
      const inputs: [Bounded, unknown][] = [
        [z.array(element).max(1), ["a", "b"]],
        [z.array(element).length(1), ["a", "b"]],
        [z.set(element).max(1), new Set(["a", "b"])],
        [z.set(element).size(1), new Set(["a", "b"])],
      ];
      for (const [schema, input] of inputs) {
        assert.equal(schema.safeParse(input).success, false);
        assert.equal((await schema.safeParseAsync(input)).success, false);
      }
      assert.equal(parsed, 0);
      assert.equal(z.array(element).max(1).safeParse(["a"]).success, true);
      assert.equal(parsed, 1);
    });
  }
});
