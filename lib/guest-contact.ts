import type {AdminClient} from "./database";
import type {AppRecord} from "./model";
import {stringValue} from "./model";
import {recordById} from "./records";
import {e164} from "./validation";

export function contactDelivery(record:AppRecord,contact:AppRecord) {
  if(contact.id!==record.customer_id||contact.kind!=="customer"||contact.status!=="active")return null;
  const requestContact=record.data.intake_contact_id===contact.id;
  if(requestContact&&record.data.intake_contact_version===contact.version) {
    return {name:stringValue(record.data.intake_name),email:stringValue(record.data.intake_email),
      phone:e164(stringValue(record.data.intake_phone)),smsConsent:record.data.intake_sms_consent===true};
  }
  if(contact.data.contact_verified!==true)return null;
  return {name:contact.title,email:stringValue(contact.data.email),phone:e164(stringValue(contact.data.phone)),
    smsConsent:contact.data.sms_consent===true&&(!requestContact||record.data.intake_sms_consent!==false)};
}

export async function guestContact(db:AdminClient,record:AppRecord) {
  return record.customer_id?contactDelivery(record,await recordById(db,record.customer_id)):null;
}
