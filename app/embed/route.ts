import { admin,appOrigin,must } from "@/lib/database";
import { publicCatalog } from "@/lib/intake";
import { definition } from "@/lib/definition";
import { AppError,uuid } from "@/lib/validation";

function html(input:string) {
  return input.replace(/[&<>"']/g,character=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[character]!));
}

function framingOrigins(value:unknown) {
  if (typeof value!=="string") return [];
  return [...new Set(value.split(/\s+/).filter(Boolean).flatMap(input=>{
    try {
      const origin=new URL(input);
      const localHttp=origin.protocol==="http:" && ["localhost","127.0.0.1"].includes(origin.hostname);
      if (origin.origin!==input || !(origin.protocol==="https:" || localHttp)) return [];
      return [origin.origin];
    } catch {return [];}
  }))];
}

function unavailable(message:string,status:number) {
  return new Response(message,{status,headers:{"Cache-Control":"no-store","Content-Security-Policy":"frame-ancestors 'none'"}});
}

export async function GET(request:Request) {
  const url=new URL(request.url);
  const id=uuid.safeParse(url.searchParams.get("location"));
  if (!id.success) return unavailable("Choose a location for this booking widget.",400);
  try {
    return await locationWidget(id.data);
  } catch (error) {
    if (!(error instanceof AppError)) console.error("Could not render the booking widget");
    return unavailable("The booking widget is temporarily unavailable.",503);
  }
}

async function locationWidget(id:string) {
  const db=admin();
  const location=must(await db.from("app_records").select("title,data").eq("kind","location").eq("status","active")
    .eq("id",id).maybeSingle());
  if (!location) return unavailable("This booking widget is unavailable.",404);
  const [catalog,published]=await Promise.all([
    publicCatalog(),
    db.from("app_records").select("id").eq("location_id",id).eq("data->>public","true").limit(1000).then(must),
  ]);
  const publishedIds=new Set((published as {id:string}[]).map(row=>row.id));
  const site=appOrigin();
  const bookings=definition.intake.flatMap(mode=>(catalog.catalog[mode.key]??[]).filter(offer=>publishedIds.has(offer.id))
    .slice(0,12).map(offer=>({
      title:offer.title,
      date:offer.starts_at ? new Intl.DateTimeFormat("en-US",{dateStyle:"medium",timeStyle:"short",
        timeZone:String(offer.detail.timezone || location.data.timezone || "America/Los_Angeles")}).format(new Date(offer.starts_at)):"",
      href:site+"/request?mode="+encodeURIComponent(mode.key)+"&offer="+encodeURIComponent(offer.id),
      available:offer.available,
    })));
  const origins=framingOrigins(location.data.embed_origins);
  const accent=definition.accent;
  const content=bookings.length ? bookings.map(booking=>'<li><div><strong>'+html(booking.title)+'</strong><p>'+
      html(booking.date)+'</p></div>'+(booking.available===0 ? "<span>Sold out</span>" :
      '<a href="'+html(booking.href)+'" target="_top">Continue</a>')+'</li>').join("") : "<li>No published times are available yet.</li>";
  return new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+
    '<title>'+html(location.title)+' booking</title><style>'+
    'body{font:15px/1.45 system-ui,sans-serif;color:#172923;margin:0}main{padding:16px}h1{font-size:21px;margin:0}p{margin:.25rem 0;color:#52665e}'+
    'ul{list-style:none;padding:0}li{display:flex;align-items:center;justify-content:space-between;gap:1rem;border-bottom:1px solid #dce6e1;padding:10px 0}'+
    'a{font-weight:650;color:'+accent+'}a:focus-visible{outline:2px solid '+accent+';outline-offset:3px}</style>'+
    '<main><h1>'+html(location.title)+'</h1><ul>'+content+'</ul><a href="'+html(site+"/request") +
    '" target="_top">Open full booking page</a></main></html>',
    {headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store",
      "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors "+(origins.join(" ")||"'none'"),
      "X-Content-Type-Options":"nosniff","Referrer-Policy":"same-origin"}});
}
