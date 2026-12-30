import { it, expect, vi } from "vitest";
import * as qmp from "./qmp.js";
import { sendMouse } from "./mouse.js";
vi.mock("./libvirt.js", () => ({requireRunningDomain:vi.fn().mockResolvedValue({State:"running",UUID:"review-uuid"})}));
vi.mock("./display.js",()=>({displayEndpoint:vi.fn().mockResolvedValue({display:"spice://127.0.0.1:5900",protocol:"spice"})}));
vi.mock("./qmp.js",async(importOriginal)=>{
  const original=await importOriginal<typeof import("./qmp.js")>();
  return {...original,probeQmp:vi.fn().mockResolvedValue({name:"tablet",absolute:true}),sendQmpInput:vi.fn()};
});
it("keeps paired button presses and releases adjacent for concurrent same-domain clicks",async()=>{
  const order:string[]=[];
  vi.mocked(qmp.sendQmpInput).mockImplementation(async (_name,events)=>{
    const event=events.find(e=>e.type==="btn")!;
    const data=event.data as {button:string;down:boolean};
    order.push(data.button+":"+(data.down?"down":"up"));
    if(data.button==="left" && data.down) await new Promise(r=>setTimeout(r,30));
  });
  await Promise.all([
    sendMouse({nameOrUuid:"same-domain",action:"click",x:.2,y:.3,button:"left",backend:"qmp"}),
    sendMouse({nameOrUuid:"same-domain",action:"click",x:.8,y:.7,button:"right",backend:"qmp"})
  ]);
  expect(order).toEqual(["left:down","left:up","right:down","right:up"]);
});
it("prevents a move from becoming a drag across another click",async()=>{
  const order:string[]=[];
  vi.mocked(qmp.sendQmpInput).mockImplementation(async (_name,events)=>{
    const event=events.find(e=>e.type==="btn");
    const data=event?.data as {down:boolean}|undefined;
    order.push(data?(data.down?"down":"up"):"move");
    if(data?.down)await new Promise(r=>setTimeout(r,30));
  });
  await Promise.all([
    sendMouse({nameOrUuid:"same-domain",action:"click",x:.2,y:.3,button:"left",backend:"qmp"}),
    sendMouse({nameOrUuid:"same-domain",action:"move",x:.8,y:.7,backend:"qmp"})
  ]);
  expect(order).toEqual(["down","up","move"]);
});
it("serializes name and UUID aliases and recovers after a failed request", async () => {
  const order:string[]=[];
  vi.mocked(qmp.sendQmpInput).mockImplementation(async (name, events) => {
    const event=events.find(e=>e.type==="btn");
    const data=event?.data as {down:boolean}|undefined;
    order.push(name+":"+(data?(data.down?"down":"up"):"move"));
    if(data?.down) throw new Error("lost reply");
  });
  const results=await Promise.allSettled([
    sendMouse({nameOrUuid:"guest",action:"click",x:.2,y:.3,button:"left",backend:"qmp"}),
    sendMouse({nameOrUuid:"review-uuid",action:"move",x:.8,y:.7,backend:"qmp"})
  ]);
  expect(results.map(x=>x.status)).toEqual(["rejected","fulfilled"]);
  expect(order).toEqual(["guest:down","guest:up","review-uuid:move"]);
});
