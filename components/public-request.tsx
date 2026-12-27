"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { definition } from "@/lib/definition";
import type { AppDefinition, Intake, PublicOffer } from "@/lib/model";
import { availableAtLocation, numberValue, stringValue, valueArray } from "@/lib/model";
import { savedQuestions } from "@/lib/booking-questions";
import { ApiError, defaultValue, displayDate, Failure, FieldInput, Glyph, messageOf, Money, requestJson, sendFile } from "./ui";

const app:AppDefinition = definition;
type CatalogResponse = {
  catalog:Record<string,PublicOffer[]>;
  options:{id:string;kind:string;activity:string;title:string;amount:number;location_id?:string|null}[];
};

export function PublicRequest({initialMode,initialOffer,pass,defaultZone}:{initialMode?:string;initialOffer?:string;pass?:string;defaultZone:string}) {
  const router = useRouter();
  const [mode,setMode] = useState<Intake>(app.intake.find((item) => item.key === initialMode) ?? app.intake[0]);
  const [catalog,setCatalog] = useState<CatalogResponse|null>(null);
  const [availabilityError,setAvailabilityError] = useState("");
  const [loadingAvailability,setLoadingAvailability] = useState(true);
  const [loadAttempt,setLoadAttempt] = useState(0);
  const [offer,setOffer] = useState(initialOffer?.toLowerCase() ?? "");
  const [name,setName] = useState("");
  const [email,setEmail] = useState("");
  const [phone,setPhone] = useState("");
  const [consent,setConsent] = useState(false);
  const [waitlist,setWaitlist] = useState(false);
  const [payLater,setPayLater]=useState(false);
  const [data,setData] = useState<Record<string,unknown>>({});
  const [answerDraft,setAnswerDraft]=useState<{schema:string;answers:Record<string,string>}|null>(null);
  const [file,setFile] = useState<File|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [savedLink,setSavedLink] = useState("");
  const requestId = useRef<string|null>(null);
  const partySizeId = useId();
  const catalogPath = offer ? "public?"+new URLSearchParams({mode:mode.key,offer}) : "public";
  useEffect(() => {
    let current = true;
    requestJson<CatalogResponse>(catalogPath).then((value) => {if (current) setCatalog(value);})
      .catch((error) => {if (current) setAvailabilityError(messageOf(error));})
      .finally(() => {if (current) setLoadingAvailability(false);});
    return () => {current = false;};
  },[catalogPath,loadAttempt]);

  const entity = app.entities.find((item) => item.key === mode.kind)!;
  const offers = catalog?.catalog[mode.key] ?? [];
  const selected = offers.find((item) => item.id === offer);
  const questionSchema=stringValue(selected?.detail.booking_question_schema);
  const bookingQuestions=savedQuestions(questionSchema);
  const bookingAnswers=answerDraft?.schema===questionSchema ? answerDraft.answers : {};
  const timezone = stringValue(selected?.detail.timezone) || defaultZone;
  const optionsFor = (kind:string) => (catalog?.options ?? []).filter(item =>
    item.kind === kind && item.activity === selected?.detail.activity &&
    availableAtLocation(stringValue(selected?.detail.location_id) || null,item.location_id));
  const tiers = optionsFor("ticket_tier");
  const addons = optionsFor("addon");
  const chosenTiers = valueArray(data.tier_lines).filter(line => tiers.some(item => item.id===line.split(":")[0]));
  const chosenAddons = valueArray(data.addons).filter(id => addons.some(item => item.id===id));
  const droppedOptions = chosenTiers.length !== valueArray(data.tier_lines).length || chosenAddons.length !== valueArray(data.addons).length;
  const currentData:Record<string,unknown> = mode.kind === "reservation" ? {...data,tier_lines:chosenTiers,addons:chosenAddons} : data;
  const tierCount = chosenTiers.reduce((total,line) => total + Number(line.split(":")[1]),0);
  const partySize = tierCount || Number(data.quantity ?? 1);
  const waitlistAvailable = mode.waitlist && selected?.detail.waitlist_available===true;
  const joinWaitlist = waitlistAvailable && waitlist;
  const deferPayment = selected?.detail.pay_later===true && payLater;
  const insufficientSeats = selected?.available !== undefined && partySize > selected.available;
  const fields = entity.fields.filter((field) => mode.fields.includes(field.key));
  const optionChoices = (options:CatalogResponse["options"]) => options.map(item => ({id:item.id,title:item.title+" · "+Money(item.amount)}));

  async function submit(event:FormEvent) {
    event.preventDefault();
    setError("");setBusy(true);
    requestId.current ??= crypto.randomUUID();
    const withDefaults = Object.fromEntries(fields.map((field) => [field.key,currentData[field.key] ?? defaultValue(field)]));
    try {
      const result = await requestJson<{portal:string}>("intake",{
        requestId:requestId.current,mode:mode.key,offer:offer || undefined,name,email,phone,smsConsent:consent,
        data:{...withDefaults,...(tierCount ? {quantity:tierCount} : {}),
          ...(questionSchema?{booking_question_schema:questionSchema,booking_answers:bookingAnswers}:{})},
        waitlist:joinWaitlist,payLater:deferPayment,passToken:mode.pass ? pass : undefined,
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
        setAvailabilityError("");setLoadingAvailability(true);setLoadAttempt(attempt=>attempt+1);
      }
    } finally { setBusy(false); }
  }

  return <main className="public-frame public-flow">
    <div className="flow-intro">
      <Link className="back-link" href="/"><Glyph name="left" size={15}/> {app.title}</Link>
      <h1>{mode.label}</h1>
      <p>{mode.description}</p>
      {app.intake.length > 1 ? <div className="tab-list" aria-label="Choose a request type">
        {app.intake.map((item) => <button type="button" key={item.key} aria-pressed={mode.key === item.key} disabled={busy}
          className={mode.key === item.key ? "selected" : ""} onClick={() => {
            if (offer) {setAvailabilityError("");setLoadingAvailability(true);}
            setMode(item);setOffer("");setData({});setAnswerDraft(null);setSavedLink("");setError("");
            setWaitlist(false);setPayLater(false);requestId.current=null;
          }}>{item.label}</button>)}
      </div> : null}
      {pass && mode.pass ? <p className="notice">A membership or class pass is linked. Use the email on that pass.</p> : null}
      {error ? <Failure>{error}</Failure> : null}
      {savedLink ? <Link className="button primary" href={savedLink}>Open saved request</Link> : null}
    </div>
    <form className="panel request-form" onSubmit={submit}>
      {mode.catalog ? <fieldset className="catalog-group">
        <legend>{mode.catalogLabel}</legend>
        {availabilityError ? <div>
          <Failure>{availabilityError}</Failure>
          <button className="button subtle" type="button" onClick={() => {
            setAvailabilityError("");setLoadingAvailability(true);setLoadAttempt(attempt => attempt+1);
          }}>Retry availability</button>
        </div> : loadingAvailability ? <p className="muted" role="status">Loading availability…</p> : null}
        {catalog && !offers.length ? <p className="empty-inline">There are no public options available right now.</p> : null}
        {offers.map((item) => <label key={item.id} className={"offer"+(offer === item.id ? " chosen" : "")}
          data-sold-out={item.available === 0 || undefined}>
          <input type="radio" name="offer" value={item.id} checked={offer === item.id} required disabled={busy || item.available===0&&item.detail.waitlist_available!==true}
            onChange={() => {
              setAvailabilityError("");setLoadingAvailability(true);
              setOffer(item.id);setData({});setAnswerDraft(null);setWaitlist(false);setPayLater(false);requestId.current=null;setError("");
            }}/>
          <span><strong>{item.title}</strong>
            {item.starts_at ? <small>{displayDate(item.starts_at,stringValue(item.detail.timezone)||defaultZone)}</small> : null}
            {item.description ? <small>{item.description}</small> : null}</span>
          <span className="offer-summary">
            {mode.kind==="reservation" ? <><span className="offer-price">{Money(numberValue(item.detail.base_amount_cents))}</span>
              <small>Base fare</small></> : item.amount_cents ? <span className="offer-price">{Money(item.amount_cents)}</span> : null}
            {item.available !== undefined ? <small className="offer-availability">{item.available === 0
              ? (item.detail.waitlist_available===true?"Full · join waitlist":"Sold out") : item.available + (item.available === 1 ? " spot left" : " spots left")}</small> : null}
          </span>
        </label>)}
      </fieldset>:null}
      <div className="subhead"><h2>Contact details</h2></div>
      <div className="form-grid">
        <label className="field"><span>Name</span><input value={name} autoComplete="name" required maxLength={120} onChange={(event) => setName(event.target.value)}/></label>
        <label className="field"><span>Email</span><input value={email} type="email" autoComplete="email" required maxLength={254} onChange={(event) => {
          if (email.toLowerCase() !== event.target.value.toLowerCase()) requestId.current=null;
          setEmail(event.target.value);
        }}/></label>
        <label className="field"><span>Mobile number (optional)</span><input value={phone} type="tel" autoComplete="tel" maxLength={35} onChange={(event) => setPhone(event.target.value)}/></label>
        <label className="toggle-line"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)}/>
          <span>Text me about this request<small>Message and data rates may apply. Reply STOP to opt out.</small></span>
        </label>
      </div>
      {fields.length ? <div className="subhead"><h2>Request details</h2></div> : null}
      {droppedOptions ? <p className="notice" role="status">A selected option is no longer available. Review the updated choices.</p> : null}
      <div className="form-grid">
        {fields.map((field) => field.key === "quantity" && tierCount ? <div key={field.key} className="field">
          <label htmlFor={partySizeId}>{field.label}</label>
          <input id={partySizeId} type="number" value={tierCount} aria-describedby={partySizeId+"-help"} readOnly/>
          <small id={partySizeId+"-help"}>Total from the selected ticket tiers.</small>
        </div> : <FieldInput key={field.key} timezone={timezone}
          field={field.key === "quantity" && selected?.available && !waitlistAvailable ? {...field,max:Math.min(field.max ?? 50,selected.available)} : field}
          choices={field.key === "tier_lines" ? optionChoices(tiers) : field.key === "addons" ? optionChoices(addons) : undefined}
          value={currentData[field.key] ?? defaultValue(field)} change={(value) => setData((previous) => ({...previous,[field.key]:value}))}/>)}
        {selected?.detail.pay_later===true?<label className="toggle-line wide"><input type="checkbox" checked={payLater}
          onChange={event=>setPayLater(event.target.checked)}/><span>Pay later</span></label>:null}
        {waitlistAvailable ? <label className="toggle-line wide"><input type="checkbox" checked={waitlist}
          onChange={(event) => setWaitlist(event.target.checked)}/><span>Join the waitlist if this time is full</span></label> : null}
        {mode.kind === "ticket" ? <label className="field wide"><span>Photo (optional)</span>
          <input type="file" aria-label="Photo (optional)" aria-describedby="ticket-photo-help" accept="image/png,image/jpeg,image/webp" onChange={(event) => setFile(event.target.files?.[0] ?? null)}/>
          <small id="ticket-photo-help">Use a photo smaller than 4 MB.</small></label> : null}
      </div>
      {bookingQuestions.length?<fieldset className="catalog-group panel-gap">
        <legend>Trip questions</legend>
        <div className="form-grid">{bookingQuestions.map(field=>{
          const set=(value:string)=>setAnswerDraft(previous=>({schema:questionSchema,
            answers:{...(previous?.schema===questionSchema?previous.answers:{}),[field.key]:value}}));
          return <label key={field.key} className="field"><span>{field.label}</span>{field.type==="text"?
            <input maxLength={200} value={bookingAnswers[field.key]??""} required={field.required} onChange={event=>set(event.target.value)}/>:
            <select value={bookingAnswers[field.key]??""} required={field.required} onChange={event=>set(event.target.value)}>
              <option value="">Choose an answer</option>
              {(field.type==="yes/no"?["Yes","No"]:field.choices).map(item=><option key={item}>{item}</option>)}
            </select>}</label>;
        })}</div>
      </fieldset>:null}
      {partySize > 50 ? <p className="notice" role="status">A booking can include up to 50 guests. Reduce the selected ticket counts.</p>
      : insufficientSeats ? <p className="notice" role="status">
        {waitlistAvailable ? "This departure has too few places for your party. Choose the waitlist or a different departure."
          : "This departure has too few places for your party. Choose a smaller party or a different departure."}
      </p> : null}
      {fields.some((field) => field.type === "datetime") ? <p className="muted">Times shown in {timezone.replaceAll("_"," ")}.</p> : null}
      <div className="actions">
        <button className="button primary" type="submit" disabled={busy || !!savedLink || !!mode.catalog &&
          (!selected || loadingAvailability || !!availabilityError || insufficientSeats && !joinWaitlist || partySize > 50)}>
          {busy ? "Saving…" : insufficientSeats && joinWaitlist ? "Join waitlist" : deferPayment ? "Request Pay Later" : mode.button}<Glyph name="right" size={17}/>
        </button>
      </div>
    </form>
  </main>;
}
