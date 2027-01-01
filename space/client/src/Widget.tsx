// The home-screen widget. The host opens this same page with #hatch_view=widget, about every 30 minutes, and a tap on it opens the course.
// Nothing here can be tapped or scrolled. It asks for its figures once (action glance) and never starts the course, so it saves nothing and records nothing.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { api, type ApiResponse } from "./api";
import "./widget.css";

type Glance = ApiResponse<typeof api, "glance">;
type Size = "small" | "medium" | "large";
// The box it is drawn in decides, because some hosts name the wrong size or none
const sizeNow = (): Size => (window.innerWidth < 250 ? "small" : window.innerHeight / window.innerWidth < 0.7 ? "medium" : "large");
const useSize = () => {
  const [size, setSize] = useState(sizeNow);
  useEffect(() => { const look = () => setSize(sizeNow()); window.addEventListener("resize", look); return () => window.removeEventListener("resize", look); }, []);
  return size;
};
const zone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } };
const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

const Block = ({ label, children }: { label: string; children?: ReactNode }) => <section className="block"><h2>{label}</h2><div className="say">{children}</div></section>;
const Korean = ({ ko, en }: { ko: string; en: string }) => <><b lang="ko">{ko}</b><span>{en}</span></>; // never one without the other

const GO = { start: "Start", half: "Continue, halfway through", next: "Next", done: "Course" };
function Go({ go }: { go: Glance["go"] }) { return <Block label={GO[go.state as keyof typeof GO]}>{capital(go.topic)}</Block>; }
function Waiting({ it }: { it: Glance["waiting"] }) {
  if (it.kind === "line" && it.ko && it.en) return <Block label={it.text}><Korean ko={it.ko} en={it.en} /></Block>;
  return <Block label="Waiting for you">{it.kind === "scene" ? `${it.text}: ${it.en}` : it.text}</Block>;
}

export function Widget() {
  const size = useSize();
  const { data, isError } = useQuery({ queryKey: ["glance"], queryFn: () => api.glance({ zone: zone() }), retry: 1, refetchInterval: 30 * 60e3 });
  const old = isError && !data, big = size !== "small";
  return (
    <div className="glance" data-size={size} data-state={data ? "ready" : old ? "failed" : "loading"}>
      <div className="top"><b>Korean Course</b>{data && <span>{data.review ? `${data.review.toLocaleString("en")} word${data.review === 1 ? "" : "s"} to review` : "No words to review"}</span>}</div>
      {old && <Block label="Can't load right now">Tap to open the course.</Block>}
      {data && <Go go={data.go} />}
      {data && big && <>
        <Block label="Word you keep missing">{data.missed ? <Korean {...data.missed} /> : "None right now"}</Block>
        <Waiting it={data.waiting} />
        <Block label="Show lines due today">{data.lines ? `${data.lines} line${data.lines === 1 ? "" : "s"} you kept ${data.lines === 1 ? "is" : "are"} back` : "None today"}</Block>
      </>}
    </div>
  );
}
