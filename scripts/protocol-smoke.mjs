import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const root = await mkdtemp(join(tmpdir(), "boxes-mcp-wire-"));
const log = join(root, "calls.jsonl");
const virsh = join(root, "virsh");
const uuid = "12345678-1234-1234-1234-123456789abc";
await writeFile(virsh, `#!${process.execPath}
const fs=require("node:fs");
const args=process.argv.slice(2);
fs.appendFileSync(process.env.BOXES_TEST_LOG, JSON.stringify(args)+"\\n");
if(args.includes("domuuid")) console.log("${uuid}");
else if(args.includes("list")) console.log(" Id   Name            State\\n-----------------------------\\n 1    fixture-vm      running");
else if(args.includes("dominfo")) console.log("Name: fixture-vm\\nUUID: ${uuid}\\nState: running");
else if(args.includes("shutdown")) console.log("fixture only");
else process.exitCode=1;
`);
await chmod(virsh, 0o700);
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([,v]) => typeof v==="string")),
  PATH: root+":"+process.env.PATH, LIBVIRT_URI: "qemu:///session", BOXES_TEST_LOG: log };
delete env.BOXES_READ_ONLY;
delete env.BOXES_ALLOWED_DOMAINS;
const command = process.execPath, args = [resolve(process.env.BOXES_MCP_SMOKE_ENTRY || "dist/src/index.js")];
async function connect(extra={}) {
 const t = new StdioClientTransport({ command, args, env: {...env, ...extra}, stderr:"pipe" });
 const client = new Client({name:"boxes-release-smoke",version:"1.0.0"});
 await client.connect(t);
 return client;
}
try {
 const c = await connect();
 try {
  assert.equal(c.getServerVersion()?.version,"2.1.0");
  const tools=await c.listTools();assert.equal(tools.tools.length,19);
  assert.equal(tools.tools.find(x=>x.name==="boxes.shutdown").annotations.destructiveHint,true);
  assert.ok(tools.tools.every(t=>t.inputSchema.additionalProperties===false));
  const malformed=await c.callTool({name:"boxes.shutdown",arguments:{nameOrUuid:"fixture-vm",force:"false"}});
  assert.equal(malformed.isError,true);
  await assert.rejects(readFile(log),{code:"ENOENT"});
  const result=await c.callTool({name:"boxes.list",arguments:{}});
  assert.equal(result.isError??false,false);
  assert.equal(result.structuredContent.domains[0].uuid,uuid);
  const good=await c.callTool({name:"boxes.shutdown",arguments:{nameOrUuid:"fixture-vm",force:false}});
  assert.equal(good.structuredContent.ok,true);
  const calls=(await readFile(log,"utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(calls.some(x=>x.includes("shutdown")&&x.includes(uuid)));
  assert.ok(!calls.some(x=>x.includes("destroy")));
 } finally { await c.close(); }
 const ro=await connect({BOXES_READ_ONLY:"1"});
 try {
  const tools=await ro.listTools();
  assert.ok(tools.tools.every(t=>t.annotations.readOnlyHint));
  const before=await readFile(log,"utf8");
  const result=await ro.callTool({name:"boxes.shutdown",arguments:{nameOrUuid:"fixture-vm",force:true}});
  assert.equal(result.isError,true);
  assert.equal(await readFile(log,"utf8"),before);
 } finally { await ro.close(); }
 const confined=await connect({BOXES_ALLOWED_DOMAINS:"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"});
 try {
  const result=await confined.callTool({name:"boxes.list",arguments:{}});
  assert.deepEqual(result.structuredContent.domains,[]);
  const deny=await confined.callTool({name:"boxes.shutdown",arguments:{nameOrUuid:"fixture-vm",force:true}});
  assert.equal(deny.isError,true);
  assert.ok(!(await readFile(log,"utf8")).includes('"destroy"'));
 } finally { await confined.close(); }
 console.log("MCP stdio handshake, 19 tool schemas/annotations, structured results, input rejection, UUID-bound backend, read-only and allowlist controls passed");
} finally { await rm(root,{recursive:true,force:true}); }
