function utcTimestamp(value:string) {
  return new Date(value).toISOString().replace(/[-:]/g,"").replace(/\.\d+Z$/,"Z");
}

export function guestCalendar(booking:{id:string;starts_at:string;ends_at:string},now:string) {
  return [
    "BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Cyber Genie//Tour Booking//EN","CALSCALE:GREGORIAN",
    "BEGIN:VEVENT","UID:"+booking.id+"@cybergenie-booking","DTSTAMP:"+utcTimestamp(now),
    "DTSTART:"+utcTimestamp(booking.starts_at),"DTEND:"+utcTimestamp(booking.ends_at),
    "SUMMARY:Tour reservation","END:VEVENT","END:VCALENDAR","",
  ].join("\r\n");
}
