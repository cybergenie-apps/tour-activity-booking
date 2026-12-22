import type {Metadata} from "next";

export function searchOrigin(env:NodeJS.ProcessEnv=process.env) {
  if(env.PUBLIC_INDEXING_ENABLED!=="true"||env.INTEGRATIONS_MODE==="demo"||
    (env.VERCEL_ENV&&env.VERCEL_ENV!=="production")||env.NODE_ENV==="development")return null;
  try {
    const url=new URL(env.APP_URL??"");
    if(url.protocol!=="https:"||url.username||url.password||url.pathname!=="/"||url.search||url.hash||
      ["localhost","127.0.0.1","[::1]"].includes(url.hostname))return null;
    return url.origin;
  }catch{return null;}
}
export const privateMetadata:Metadata={robots:{index:false,follow:false}};

export function publicPageMetadata(path:string,title:string,summary:string,photo?:{src:string;alt:string}):Metadata {
  const origin=searchOrigin();
  const canonical=origin?origin+path:undefined;
  const description=summary.replace(/\s+/g," ").trim().slice(0,160);
  const images=photo?[{url:photo.src,alt:photo.alt}]:undefined;
  return {title,description,robots:{index:!!origin,follow:!!origin},alternates:canonical?{canonical}:undefined,
    openGraph:{title,description,type:"website",siteName:"Tour Booking",url:canonical,images},
    twitter:{title,description,card:photo?"summary_large_image":"summary",images:photo?[photo.src]:undefined}};
}
