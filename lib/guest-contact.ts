import type {AdminClient} from "./database";
import type {AppRecord} from "./model";
import {stringValue} from "./model";
import {recordById} from "./records";
import {e164} from "./validation";

export function contactDelivery(record:AppRecord,contact:AppRecord) {
  if(record.data.legacy_guest_review===true||contact.id!==record.customer_id||contact.kind!=="customer"||contact.status!=="active")return null;
  const email=stringValue(contact.data.email),phone=e164(stringValue(contact.data.phone));
  if(record.data.intake_contact_id===contact.id) {
    const snapshot={name:stringValue(record.data.intake_name),email:stringValue(record.data.intake_email),
      phone:e164(stringValue(record.data.intake_phone)),smsConsent:record.data.intake_sms_consent===true};
    const originalEmail=stringValue(record.data.intake_original_email??record.data.intake_email);
    const originalPhone=e164(stringValue(record.data.intake_original_phone??record.data.intake_phone));
    if(email!==originalEmail||phone!==originalPhone||
      record.data.intake_original_contact_verified===true&&contact.data.contact_verified!==true)return null;
    if(snapshot.phone===phone&&record.data.intake_original_sms_consent===true&&contact.data.sms_consent!==true)snapshot.smsConsent=false;
    return snapshot;
  }
  if(contact.data.contact_verified!==true)return null;
  return {name:contact.title,email,phone,smsConsent:contact.data.sms_consent===true};
}

export async function guestContact(db:AdminClient,record:AppRecord) {
  return record.customer_id?contactDelivery(record,await recordById(db,record.customer_id)):null;
}
