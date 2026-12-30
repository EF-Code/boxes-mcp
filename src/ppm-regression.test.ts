import { it, expect, vi } from "vitest";
import * as exec from "./exec.js";
import { captureScreenshot } from "./screenshot.js";
import { writeFile } from "node:fs/promises";
import { PNG } from "pngjs";
vi.mock("./exec.js");
vi.mock("./libvirt.js", () => ({ requireRunningDomain: vi.fn().mockResolvedValue({State:"running"}) }));
it("preserves a first LF-valued pixel following a single CR separator",async()=>{
  const ppm=Buffer.concat([Buffer.from("P6\n1 1\n255\r"),Buffer.from([10,77,99])]);
  vi.mocked(exec.sh).mockImplementation(async (_cmd,args)=>{
    if(args.includes("screenshot"))await writeFile(args[args.indexOf("--file")+1],ppm);
    return {stdout:"",stderr:""};
  });
  const r=await captureScreenshot({nameOrUuid:"review-cr"});
  expect([...PNG.sync.read(Buffer.from(r.data,"base64")).data]).toEqual([10,77,99,255]);
});
it("still accepts CRLF followed by a first LF-valued pixel",async()=>{
  const ppm=Buffer.concat([Buffer.from("P6\r\n1 1\r\n255\r\n"),Buffer.from([10,77,99])]);
  vi.mocked(exec.sh).mockImplementation(async (_cmd,args)=>{
    if(args.includes("screenshot"))await writeFile(args[args.indexOf("--file")+1],ppm);
    return {stdout:"",stderr:""};
  });
  const r=await captureScreenshot({nameOrUuid:"review-crlf"});
  expect([...PNG.sync.read(Buffer.from(r.data,"base64")).data]).toEqual([10,77,99,255]);
});
it("accepts a comment after maxval and rejects extra raster bytes", async () => {
  let ppm=Buffer.concat([Buffer.from("P6\n1 1\n255# end\n"),Buffer.from([10,77,99])]);
  vi.mocked(exec.sh).mockImplementation(async (_cmd,args)=>{
    if(args.includes("screenshot"))await writeFile(args[args.indexOf("--file")+1],ppm);
    return {stdout:"",stderr:""};
  });
  const r=await captureScreenshot({nameOrUuid:"review-comment"});
  expect([...PNG.sync.read(Buffer.from(r.data,"base64")).data]).toEqual([10,77,99,255]);
  ppm=Buffer.concat([ppm,Buffer.from([0])]);
  await expect(captureScreenshot({nameOrUuid:"review-extra"})).rejects.toMatchObject({code:"BACKEND_UNAVAILABLE"});
});
