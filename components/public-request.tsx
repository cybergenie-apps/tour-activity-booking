"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { definition } from "@/lib/definition";
import type { AppDefinition, Intake, PublicOffer } from "@/lib/model";
import { availableAtLocation, stringValue, valueArray } from "@/lib/model";
import { savedQuestions } from "@/lib/booking-questions";
import { ApiError, defaultValue, displayDate, Failure, FieldInput, Glyph, messageOf, Money, requestJson, sendFile } from "./ui";

const app:AppDefinition = definition;
type CatalogResponse = {
  catalog:Record<string,PublicOffer[]>;
  options:{id:string;kind:string;activity:string;title:string;amount:number;location:string|null}[];
};

export function PublicRequest({initialMode,initialOffer,pass,defaultZone}:{initialMode?:string;initialOffer?:string;pass?:string;defaultZone:string}) {
  const router = useRouter();
  const [mode,setMode] = useState<Intake>(app.intake.find((item) => item.key === initialMode) ?? app.intake[0]);
  const [catalog,setCatalog] = useState<CatalogResponse|null>(null);
  const [catalogLoading,setCatalogLoading]=useState(true);
  const [catalogError,setCatalogError]=useState("");
  const [offer,setOffer] = useState(initialOffer ?? "");
  const [name,setName] = useState("");
  const [email,setEmail] = useState("");
  const [phone,setPhone] = useState("");
  const [consent,setConsent] = useState(false);
  const [waitlist,setWaitlist] = useState(false);
  const [payLater,setPayLater]=useState(false);
  const [data,setData] = useState<Record<string,unknown>>({});
  const [bookingAnswers,setBookingAnswers]=useState<Record<string,string>>({});
  const [file,setFile] = useState<File|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [savedLink,setSavedLink] = useState("");
  const requestId = useRef<string|null>(null);
  useEffect(() => {
    let current = true;
    requestJson<CatalogResponse>("public").then((value) => {if(current)setCatalog(value);})
      .catch((error) => {if(current)setCatalogError(messageOf(error));})
      .finally(()=>{if(current)setCatalogLoading(false);});
    return () => {current = false;};
  },[]);

  const entity = app.entities.find((item) => item.key === mode.kind)!;
  const offers = catalog?.catalog[mode.key] ?? [];
  const selected = offers.find((item) => item.id === offer);
  const questionSchema=stringValue(selected?.detail.booking_question_schema);
  const bookingQuestions=savedQuestions(questionSchema);
  const timezone = stringValue(selected?.detail.timezone) || defaultZone;
  const canWaitlist=selected?.detail.waitlist_available===true;
  const tierCount=valueArray(data.tier_lines).reduce((sum,line)=>sum+Number(line.split(":")[1]||0),0);
  const partySize=tierCount||Number(data.quantity??1);
  const overCapacity=mode.kind==="reservation" && selected?.available!==undefined && partySize>selected.available;
  const invalidParty=mode.kind==="reservation"&&(!Number.isInteger(partySize)||partySize<1||partySize>50);
  const waitlistChosen=canWaitlist&&waitlist;
  const partyBlocked=invalidParty||overCapacity&&!waitlistChosen;
  const quantityMax=waitlistChosen?50:Math.min(50,selected?.available||50);
  async function retryAvailability() {
    setCatalogLoading(true);setCatalogError("");
    try {
      const updated=await requestJson<CatalogResponse>("public");
      setCatalog(updated);
      const current=updated.catalog[mode.key]?.find(item=>item.id===offer);
      if(current&&mode.kind==="reservation") {
        const options=updated.options.filter(item=>item.activity===current.detail.activity&&
          availableAtLocation(item.location,stringValue(current.detail.location)||null));
        const tiers=new Set(options.filter(item=>item.kind==="ticket_tier").map(item=>item.id));
        const addons=new Set(options.filter(item=>item.kind==="addon").map(item=>item.id));
        setData(previous=>({...previous,tier_lines:valueArray(previous.tier_lines).filter(line=>tiers.has(line.split(":")[0])),
          addons:valueArray(previous.addons).filter(id=>addons.has(id))}));
        if(stringValue(current.detail.booking_question_schema)!==questionSchema)setBookingAnswers({});
      }
    }catch(error){setCatalogError(messageOf(error));}
    finally{setCatalogLoading(false);}
  }
  const fields = entity.fields.filter((field) => mode.fields.includes(field.key));
  const optionChoices = (kind:string) => (catalog?.options ?? []).filter((item) => item.kind === kind && item.activity === selected?.detail.activity &&
    availableAtLocation(item.location,stringValue(selected?.detail.location)||null))
    .map((item) => ({id:item.id,title:item.title+" · "+Money(item.amount)}));

  async function submit(event:FormEvent) {
    event.preventDefault();
    setError("");setBusy(true);
    requestId.current ??= crypto.randomUUID();
    const withDefaults = Object.fromEntries(fields.map((field) => [field.key,data[field.key] ?? defaultValue(field)]));
    if(mode.kind==="reservation")withDefaults.quantity=partySize;
    try {
      const result = await requestJson<{portal:string}>("intake",{
        requestId:requestId.current,mode:mode.key,offer:offer || undefined,name,email,phone,smsConsent:consent,
        data:{...withDefaults,...(questionSchema?{booking_question_schema:questionSchema,booking_answers:bookingAnswers}:{})},
        waitlist:waitlistChosen,payLater:selected?.detail.pay_later===true && payLater,passToken:mode.pass ? pass : undefined,
      });
      if (file) {
        try { await sendFile(file,{token:result.portal.split("/").at(-1)}); }
        catch {
          setSavedLink(result.portal);setError("Your request was saved. Open it to try attaching the photo again.");
          return;
        }
      }
      router.push(result.portal);
    } catch (error) {
      setError(messageOf(error));
      if (error instanceof ApiError && (error.code === "CAPACITY" || error.code === "SCHEDULE" || error.code === "OFFER")) {
        await retryAvailability();
      }
    } finally { setBusy(false); }
  }

  return <main className="public-frame public-flow">
    <div className="flow-intro">
      <Link className="back-link" href="/"><Glyph name="left" size={15}/> {app.title}</Link>
      <h1>{mode.label}</h1>
      <p>{mode.description}</p>
      {app.intake.length > 1 ? <div className="tab-list" aria-label="Choose a request type">
        {app.intake.map((item) => <button type="button" key={item.key} aria-pressed={mode.key === item.key}
          className={mode.key === item.key ? "selected" : ""} onClick={() => {
            setMode(item);setOffer("");setData({});setWaitlist(false);setPayLater(false);setBookingAnswers({});setSavedLink("");setError("");requestId.current=null;
          }}>{item.label}</button>)}
      </div> : null}
      {pass && mode.pass ? <p className="notice">A membership or class pass is linked. Use the email on that pass.</p> : null}
      {error ? <Failure>{error}</Failure> : null}
      {savedLink ? <Link className="button primary" href={savedLink}>Open saved request</Link> : null}
    </div>
    <form className="panel request-form" onSubmit={submit}>
      {mode.catalog ? <fieldset className="catalog-group">
        <legend>{mode.catalogLabel}</legend>
        {catalogLoading?<p className="muted" role="status">Loading availability…</p>:null}
        {catalogError?<><Failure>Availability could not be loaded. Try again to see the current options.</Failure>
          <button type="button" className="button subtle" disabled={catalogLoading} onClick={()=>void retryAvailability()}>Retry availability</button></>:null}
        {!catalogLoading&&!catalogError&&catalog&&!offers.length?<p className="empty-inline">There are no public options available right now.</p>:null}
        {offers.map((item) => <label key={item.id} className={"offer"+(offer === item.id ? " chosen" : "")}
          data-sold-out={item.available === 0 || undefined}>
          <input type="radio" name="offer" value={item.id} checked={offer === item.id} required disabled={item.available===0&&item.detail.waitlist_available!==true}
            onChange={() => {setOffer(item.id);setData({});setWaitlist(false);setPayLater(false);setBookingAnswers({});requestId.current=null;setError("");}}/>
          <span><strong>{item.title}</strong>
            {item.starts_at ? <small>{displayDate(item.starts_at,stringValue(item.detail.timezone))}</small> : null}
            {item.description ? <small>{item.description}</small> : null}</span>
          <span className="offer-summary">
            {item.amount_cents ? <span className="offer-price">{Money(item.amount_cents)}</span> : null}
            {item.available !== undefined ? <small className="offer-availability">{item.available === 0
              ? (item.detail.waitlist_available===true?"Full · join waitlist":"Sold out") : item.available + (item.available === 1 ? " spot left" : " spots left")}</small> : null}
          </span>
        </label>)}
      </fieldset>:null}
      <div className="subhead"><h2>Contact details</h2></div>
      <div className="form-grid">
        <label className="field"><span>Name</span><input value={name} autoComplete="name" required maxLength={120} onChange={(event) => setName(event.target.value)}/></label>
        <label className="field"><span>Email</span><input value={email} type="email" autoComplete="email" required maxLength={254} onChange={(event) => setEmail(event.target.value)}/></label>
        <label className="field"><span>Mobile number (optional)</span><input value={phone} type="tel" autoComplete="tel" maxLength={35} onChange={(event) => setPhone(event.target.value)}/></label>
        <label className="toggle-line"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)}/>
          <span>Text me about this request<small>Message and data rates may apply. Reply STOP to opt out.</small></span>
        </label>
      </div>
      {fields.length ? <div className="subhead"><h2>Request details</h2></div> : null}
      <div className="form-grid">
        {fields.map((field) => field.key==="quantity"&&tierCount>0?
          <label key={field.key} className="field"><span>Guests (total)</span><input type="number" readOnly aria-label="Guests (total)" value={tierCount}/><small>Calculated from the traveler mix.</small></label>:
          <FieldInput key={field.key} timezone={timezone}
            field={field.key==="quantity"?{...field,max:quantityMax}:field}
            choices={field.key==="tier_lines"||field.key==="addons"?optionChoices(field.target??""):undefined}
            value={data[field.key]??defaultValue(field)} change={(value)=>setData(previous=>({...previous,[field.key]:value}))}/>)}
        {invalidParty?<p className="field wide notice error" role="alert">Enter a total of 1 to 50 guests.</p>:null}
        {!invalidParty&&overCapacity?<p className="field wide notice" role="status">{waitlistChosen?
          "This party exceeds current availability. Your request may join the waitlist.":canWaitlist?
          "This party exceeds current availability. Reduce the guest count or choose the waitlist.":"This party exceeds current availability. Reduce the guest count or select another departure."}</p>:null}
        {selected?.detail.pay_later===true?<label className="toggle-line wide"><input type="checkbox" checked={payLater}
          onChange={event=>setPayLater(event.target.checked)}/><span>Pay later<small>Without a verified guest account, the operator reviews your request before reserving places.</small></span></label>:null}
        {mode.waitlist && selected?.detail.waitlist_available===true ? <label className="toggle-line wide"><input type="checkbox" checked={waitlist}
          onChange={(event) => setWaitlist(event.target.checked)}/><span>Join the waitlist if this time is full</span></label> : null}
        {mode.kind === "ticket" ? <label className="field wide"><span>Photo (optional)</span>
          <input type="file" aria-label="Photo (optional)" aria-describedby="ticket-photo-help" accept="image/png,image/jpeg,image/webp" onChange={(event) => setFile(event.target.files?.[0] ?? null)}/>
          <small id="ticket-photo-help">Use a photo smaller than 4 MB.</small></label> : null}
      </div>
      {bookingQuestions.length?<fieldset className="catalog-group panel-gap">
        <legend>Trip questions</legend>
        <div className="form-grid">{bookingQuestions.map(field=>{
          const set=(value:string)=>setBookingAnswers(previous=>({...previous,[field.key]:value}));
          return <label key={field.key} className="field"><span>{field.label}</span>{field.type==="text"?
            <input maxLength={200} value={bookingAnswers[field.key]??""} required={field.required} onChange={event=>set(event.target.value)}/>:
            <select value={bookingAnswers[field.key]??""} required={field.required} onChange={event=>set(event.target.value)}>
              <option value="">Choose an answer</option>
              {(field.type==="yes/no"?["Yes","No"]:field.choices).map(item=><option key={item}>{item}</option>)}
            </select>}</label>;
        })}</div>
      </fieldset>:null}
      {fields.some((field) => field.type === "datetime") ? <p className="muted">Times shown in {timezone.replaceAll("_"," ")}.</p> : null}
      <div className="actions">
        <button className="button primary" type="submit" disabled={busy || catalogLoading || !!catalogError || !!savedLink || !!mode.catalog && (!selected || partyBlocked)}>
          {busy?"Saving…":overCapacity&&waitlistChosen?"Join waitlist":mode.button}<Glyph name="right" size={17}/>
        </button>
      </div>
    </form>
  </main>;
}
