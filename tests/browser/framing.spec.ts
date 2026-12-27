import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { admin, integrationsMode, must } from "../../lib/database";

test("only an approved origin can frame the location booking widget",async ({page,baseURL})=>{
  expect(integrationsMode()).toBe("demo");
  const db=admin();
  const id=randomUUID();
  const origin=new URL(baseURL!).origin;
  const widget=origin+"/embed?location="+id;
  const booking=origin+"/request";
  const openParent=async()=>{
    const server=createServer((request,response)=>{
      const target=request.url==="/widget"?widget:booking;
      response.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
      response.end(`<!doctype html><title>Synthetic parent</title><iframe title="Booking frame" src="${target}"></iframe>`);
    }).listen(0,"127.0.0.1");
    await once(server,"listening");
    const address=server.address();
    if (!address||typeof address==="string") throw new Error("No loopback frame test address.");
    return {origin:`http://127.0.0.1:${address.port}`,close:()=>new Promise<void>(resolve=>server.close(()=>resolve()))};
  };
  const [approved,unrelated]=await Promise.all([openParent(),openParent()]);
  const expectBlocked=async (parent:string,target:string)=>{
    const failed=page.waitForEvent("requestfailed",request=>request.url()===target);
    await page.goto(parent);
    expect((await failed).failure()?.errorText).toMatch(/ERR_BLOCKED_BY_RESPONSE|ERR_BLOCKED_BY_CSP/);
  };

  try {
    for (const path of ["/","/request","/trips","/sign-in","/workspace"]) {
      const response=await page.request.get(path);
      expect(response.headers()["content-security-policy"],path).toBe("frame-ancestors 'none'");
    }
    must(await db.from("app_records").insert({id,kind:"location",title:"Synthetic widget location",status:"active",
      data:{embed_origins:approved.origin}}));
    const response=await page.request.get(widget);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-security-policy"]).toContain("frame-ancestors "+approved.origin);
    expect(response.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    expect((await page.request.get("/embed")).headers()["content-security-policy"]).toBe("frame-ancestors 'none'");
    await page.goto(approved.origin+"/widget");
    const embedded=page.frameLocator('iframe[title="Booking frame"]');
    await expect(embedded.getByRole("heading",{name:"Synthetic widget location"})).toBeVisible();
    const link=embedded.getByRole("link",{name:"Open full booking page"});
    await expect(link).toHaveAttribute("target","_top");
    await expect(link).toHaveAttribute("href",booking);
    await expectBlocked(unrelated.origin+"/widget",widget);
    await expectBlocked(approved.origin+"/booking",booking);
  } finally {
    await Promise.all([approved.close(),unrelated.close()]);
    must(await db.from("app_records").delete().eq("id",id));
  }
});
