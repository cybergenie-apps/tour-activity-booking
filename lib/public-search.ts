import { isIP } from "node:net";
import type { Metadata } from "next";

export const noIndex = {index:false,follow:false};

export function searchOrigin(env:Readonly<Record<string,string|undefined>>=process.env) {
  if (env.PUBLIC_INDEXING!=="enabled" || env.NODE_ENV!=="production" || env.INTEGRATIONS_MODE==="demo" ||
    env.VERCEL_ENV && env.VERCEL_ENV!=="production" || !env.APP_URL || !URL.canParse(env.APP_URL)) return null;
  const url = new URL(env.APP_URL);
  const host = url.hostname.replace(/\.$/,"");
  if (url.protocol!=="https:" || url.username || url.password || url.pathname!=="/" || url.search || url.hash ||
    !host.includes(".") || isIP(host) || /\.(localhost|local|internal|test|invalid|example)$/.test(host)) return null;
  return url.origin;
}

export function publicMetadata({title,description,path,image,index=true}:{title:string;description:string;path:string;
  image?:{src:string;alt:string};index?:boolean}):Metadata {
  const origin=searchOrigin();
  const openGraph={type:"website" as const,title,description,images:image?[{url:image.src,alt:image.alt}]:undefined};
  if (!origin || !index) return {title,description,robots:noIndex,openGraph};
  const url=new URL(path,origin).href;
  return {title,description,robots:{index:true,follow:true},alternates:{canonical:url},
    openGraph:{...openGraph,url}};
}
