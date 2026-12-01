// Shows a covered period such as "Nov 1 to Nov 15 2026" with the year(s) in bold.
export default function PeriodText({ text }) {
  if (!text) return null;
  return String(text).split(/(\b\d{4}\b)/).map((part, i) => (/^\d{4}$/.test(part) ? <strong key={i}>{part}</strong> : part));
}