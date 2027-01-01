// The home-screen widget. The host opens this same page with #hatch_view=widget, about every 30 minutes, and a tap on it opens the course.
// Nothing here can be tapped or scrolled. It asks for its figures once (action glance) and never starts the course, so it saves nothing and records nothing.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type ApiResponse } from "./api";
import "./widget.css";

type Glance = ApiResponse<typeof api, "glance">;
type Size = "small" | "medium" | "large";
// The box it is drawn in decides, because some hosts name the wrong size or none
const sizeNow = (): Size => (window.innerWidth < 250 ? "small" : window.innerHeight / window.innerWidth < 0.7 ? "medium" : "large");
const useBox = () => {
  const [box, setBox] = useState(() => ({ size: sizeNow(), at: 0 }));
  useEffect(() => { const look = () => setBox((b) => ({ size: sizeNow(), at: b.at + 1 })); window.addEventListener("resize", look); document.fonts?.ready.then(look); return () => window.removeEventListener("resize", look); }, []);
  return box;
};
const zone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } };
const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

// Widgets differ in size from phone to phone, and nobody can scroll one. So every text comes in several wordings, the best one first, and the first that fits its place is drawn.
// A wording is a list of lines: [English], or [Korean, its English].
const SCALES = [1, 0.87, 0.75]; // a little smaller before a shorter wording. widget.css stops at 11 px
const fits = (e: HTMLElement) => e.scrollHeight <= e.clientHeight && e.scrollWidth <= e.clientWidth && Array.from(e.children).every((c) => c.scrollWidth <= c.clientWidth);
function Fit({ as: Tag = "div", className, lines, at }: { as?: "div" | "h2" | "span"; className?: string; lines: string[][]; at: number }) {
  const ref = useRef<HTMLDivElement & HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const e = ref.current; if (!e) return;
    for (const l of lines) for (const k of SCALES) {
      e.style.setProperty("--k", String(k)); e.replaceChildren(...l.map((t, i) => { const row = document.createElement(l.length > 1 && !i ? "b" : "span"); if (l.length > 1 && !i) row.lang = "ko"; row.textContent = t; return row; }));
      if (fits(e)) return;
    }
  }, [JSON.stringify(lines), at]);
  return <Tag ref={ref} className={className} />;
}
// Shorter wordings: the first meaning of several, then whole words from the front
const senses = (t: string) => [...new Set([t, t.split(";")[0]!, t.split(/[;,]/)[0]!])].map((x) => x.trim()).filter(Boolean);
const cuts = (t: string) => { const w = t.split(/\s+/); return w.slice(1).map((_, i) => w.slice(0, w.length - 1 - i).join(" ").replace(/[,;:]$/, "") + "…"); };
const english = (t: string) => [...senses(t), ...cuts(t)].map((x) => [x]);
function korean(ko: string, en: string): string[][] { // never one without the other. The longer a line has to become shorter, the more both do
  const a = [ko, ...cuts(ko)], b = [...senses(en), ...cuts(senses(en).at(-1)!)], all = a.flatMap((k, i) => b.map((e, j) => ({ k, e, cost: Math.max(i / a.length, j / b.length) })));
  return all.sort((x, y) => x.cost - y.cost).map(({ k, e }) => [k, e]);
}

type Part = { at: number; label: string[]; lines: string[][] };
const Block = ({ at, label, lines }: Part) => <section className="block"><Fit as="h2" at={at} lines={label.map((l) => [l])} /><Fit className="say" at={at} lines={lines} /></section>;

const GO = { start: ["Start"], half: ["Continue, halfway through", "Continue, halfway", "Continue"], next: ["Next"], done: ["Course"] };
function waiting(it: Glance["waiting"]): Omit<Part, "at"> {
  if (it.kind === "line" && it.ko && it.en) return { label: [it.text], lines: korean(it.ko, it.en) };
  const label = ["Waiting for you", "Waiting"];
  if (it.kind === "scene") return { label, lines: [[`${it.text}: ${it.en}`], ...english(it.en ?? it.text)] };
  if (it.kind === "writing") return { label, lines: [[it.text], [it.text.split(":")[0]!], ["Writing marked"]] };
  if (it.kind === "report") return { label, lines: [[it.text], ["New report card"], ["Report card"]] };
  return { label, lines: it.kind === "test" ? [[it.text], [/exam/.test(it.text) ? "An exam is ready" : "A unit test is ready"], ["Test ready"]] : [[it.text], ["Nothing now"]] };
}
const back = (n: number) => { const l = `${n} line${n === 1 ? "" : "s"}`; return [[`${l} you kept ${n === 1 ? "is" : "are"} back`], [`${l} back`]]; };
// Large has room for one more thing beside what is waiting
function beside(d: Glance): Omit<Part, "at"> {
  if (!d.lines && d.missed) return { label: ["Word you keep missing", "Often missed"], lines: korean(d.missed.ko, d.missed.en) };
  return { label: ["Show lines due today", "Show lines today", "Show lines"], lines: d.lines ? back(d.lines) : [["None today"]] };
}
function quiet(d: Glance): string[][] { // medium has one line for all of it: what waits for an answer, then the show lines, then something to read
  const it = d.waiting, s = d.lines === 1 ? "" : "s";
  if (d.lines && !["writing", "report", "test"].includes(it.kind)) return [[`${d.lines} show line${s} due today`], [`${d.lines} show line${s} due`]];
  return it.kind === "none" ? [["Nothing waiting"]] : waiting(it).lines;
}

// How long ago the last lesson was, warmer as it gets longer. Hours only on the same day, where they say more than "today"
const ago = ({ days, hours }: { days: number; hours: number }) => days > 1 ? [`${days} days ago`, `${days} days`] : days ? ["yesterday"] : hours ? [`${hours} hour${hours === 1 ? "" : "s"} ago`, "today"] : ["today"];
const warmth = (days: number) => (days > 3 ? "long" : days ? "some" : "fresh");

// The album. 참 is what teachers in Korea stamp on homework, short for "very well done", so its English always stands next to it
const Stamp = ({ on, today }: { on: boolean; today: boolean }) => <i className="stamp" data-k={on ? "on" : today ? "today" : "off"} lang={on ? "ko" : undefined}>{on ? "참" : today ? "?" : ""}</i>;
const Album = ({ days }: { days: boolean[] }) => <div className="album" role="img" aria-label={`Studied on ${days.filter(Boolean).length} of the last ${days.length} days`}>{days.map((on, i) => <Stamp key={i} on={on} today={i === days.length - 1} />)}</div>;
const Meaning = ({ days }: { days: boolean[] }) => { // medium has room for one of the two
  const any = days.some(Boolean), open = !days.at(-1) && (!any || days.length > 7);
  return <span className="key">{any && <span><b lang="ko">참</b> well done</span>}{open && <span className="open"><b>?</b> today</span>}</span>;
};

function Face({ data, size, at }: { data: Glance; size: Size; at: number }) {
  const { go, last } = data, today = data.days.at(-1) ?? false, topic = english(capital(go.topic)), label = GO[go.state as keyof typeof GO].map((l) => [l]);
  if (size === "small") return <>
    <section className="go"><Fit as="h2" at={at} lines={label} /><Fit className="say" at={at} lines={topic} /></section>
    <section className="row"><Stamp on={today} today />
      <div className="side"><Fit className="one" at={at} lines={today ? [["Well done"]] : [["Today's stamp"], ["Today"]]} />{last && <div data-warmth={warmth(last.days)}><span>Last lesson:</span><Fit className="one" at={at} lines={ago(last).map((l) => [l])} /></div>}</div>
    </section>
  </>;
  const days = size === "large" ? data.days : data.days.slice(-7);
  return <>
    <section className="go"><div className="over"><Fit as="h2" at={at} lines={label} />{last && <span className="pill" data-warmth={warmth(last.days)}>Last lesson: {ago(last)[0]}</span>}</div><Fit className="say" at={at} lines={topic} /></section>
    <section className="row"><Album days={days} /><Meaning days={days} /></section>
    {size === "medium" ? <Fit className="quiet" at={at} lines={quiet(data)} /> : <div className="two"><Block at={at} {...waiting(data.waiting)} /><Block at={at} {...beside(data)} /></div>}
  </>;
}

export function Widget() {
  const { size, at } = useBox();
  const { data, isError } = useQuery({ queryKey: ["glance"], queryFn: () => api.glance({ zone: zone() }), retry: 1, refetchInterval: 30 * 60e3 });
  const old = isError && !data, n = data ? data.review.toLocaleString("en") : "";
  return (
    <div className="glance" data-size={size} data-state={data ? "ready" : old ? "failed" : "loading"}>
      <div className="top">{!(data && size === "small") && <b>Korean Course</b>}{data && <Fit as="span" at={at} lines={data.review ? [[`${n} word${data.review === 1 ? "" : "s"} to review`], [`${n} to review`]] : [["No words to review"], ["No reviews"]]} />}</div>
      {old && <Block at={at} label={["Can't load right now", "Can't load"]} lines={[["Tap to open the course."], ["Tap to open"]]} />}
      {data && <Face data={data} size={size} at={at} />}
    </div>
  );
}
