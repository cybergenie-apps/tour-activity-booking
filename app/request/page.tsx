import { PublicHeader } from "@/components/branding";
import { PublicRequest } from "@/components/public-request";
import { defaultZone } from "@/lib/records";

export const metadata={title:"Booking request | Tour Booking"};

export default async function RequestPage({searchParams}:{searchParams:Promise<{mode?:string;offer?:string;pass?:string}>}) {
  const params = await searchParams;
  return <><PublicHeader/><PublicRequest initialMode={params.mode} initialOffer={typeof params.offer==="string"?params.offer:undefined}
    pass={params.pass} defaultZone={defaultZone}/></>;
}
