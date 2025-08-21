import React, { useMemo, useRef, useState, useEffect } from "react";
import {
  Plus,
  Calendar as CalendarIcon,
  Clock3,
  Save,
  X,
  Eye,
  ArrowLeft,
  ChevronDown,
  Lock,
} from "lucide-react";
import { supabase } from "./lib/supabase";

/**
 * Танцевальная студия — бронирование залов (тёмная тема)
 * Главная → «Добавить занятие», «Занятость залов», «Управление» (пароль 934).
 * Добавление: шаг 10 мин, «впритык» разрешён, Педагог/Тип обязательны.
 * Обзор: только дни с бронями (только занятые залы), чанк-подгрузка и кэш.
 * Управление: счётчик «Индива» по месяцам.
 */

// Справочники
const ROOMS = ["Белый", "Серый", "Черный"] as const;
const TEACHERS = ["Саша", "Яна", "Гриша", "Соня", "Вика", "Даша", "Ника", "Таня", "Богдан"] as const;
const TYPES = ["Группа", "Индива", "Мастеркласс", "Педагог", "Аренда"] as const;

type Room = (typeof ROOMS)[number];
type Teacher = (typeof TEACHERS)[number];
type LessonType = (typeof TYPES)[number];

// Временная шкала
const START_MIN = 7 * 60;
const END_MIN = 24 * 60;
const DAY_MIN = END_MIN - START_MIN;
const PX_PER_MIN = 2;
const SNAP = 10;
const DEFAULT_DURATION = 60;
const MIN_DURATION = 15;

// Обзор: размер чанка + кэш
const CHUNK_LIMIT = 100;
const CACHE_KEY = "dance_bookings_cache_v1";

// Модели
interface Booking {
  id: string;
  date: string; // YYYY-MM-DD
  room: Room;
  start: number;
  end: number;
  teacher: Teacher;
  type: LessonType;
  note?: string;
}
interface Draft extends Omit<Booking, "id" | "teacher" | "type"> {
  teacher?: Teacher;
  type?: LessonType;
  id?: string;
}

// Утилиты
const pad = (n: number) => String(n).padStart(2, "0");
const m2hm = (m: number) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const snapToStep = (mins: number, step = SNAP) => Math.round(mins / step) * step;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const genId = () => Math.random().toString(36).slice(2, 9);
const overlaps = (aS: number, aE: number, bS: number, bE: number) => aS < bE && aE > bS;

function dateTodayString() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function addDaysStr(isoDate: string, days: number) {
  const d = new Date(isoDate + "T00:00:00");
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function ymNow(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}
function monthStartEnd(ym: string): { start: string; end: string } {
  const [ys, ms] = ym.split("-");
  const y = Number(ys);
  const m = Number(ms) - 1;
  const s = new Date(y, m, 1);
  const e = new Date(y, m + 1, 0);
  return {
    start: `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`,
    end: `${e.getFullYear()}-${pad(e.getMonth() + 1)}-${pad(e.getDate())}`,
  };
}
function upsertById<T extends { id: string }>(arr: T[], item: T) {
  const i = arr.findIndex((x) => x.id === item.id);
  if (i === -1) return [...arr, item];
  const copy = arr.slice();
  copy[i] = item;
  return copy;
}
function mergeUnique<T extends { id: string }>(prev: T[], next: T[]) {
  const map = new Map(prev.map((x) => [x.id, x] as const));
  for (const n of next) map.set(n.id, n);
  return Array.from(map.values());
}

// --------- Хранилище: Supabase (если есть) или localStorage ----------
function useBookingsStore() {
  const remote = !!supabase;

  const [items, setItems] = useState<Booking[]>(() => {
    if (!remote) {
      try {
        const raw = localStorage.getItem("dance_bookings_v1");
        if (raw) return JSON.parse(raw);
      } catch {}
      return [];
    }
    // быстрый старт из кэша (только будущие)
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return [];
      const today = dateTodayString();
      return (JSON.parse(raw) as Booking[]).filter((b) => b.date >= today);
    } catch {
      return [];
    }
  });

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // persist локально (локальный режим)
  useEffect(() => {
    if (remote) return;
    try {
      localStorage.setItem("dance_bookings_v1", JSON.stringify(items));
    } catch {}
  }, [items, remote]);

  // кэш для обзора
  useEffect(() => {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(items));
    } catch {}
  }, [items]);

  // realtime
  useEffect(() => {
    if (!remote || !supabase) return;
    const sb = supabase;
    const ch = sb
      .channel("bookings")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "bookings" }, (p: any) =>
        setItems((prev) => upsertById(prev, p.new as Booking))
      )
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "bookings" }, (p: any) =>
        setItems((prev) => upsertById(prev, p.new as Booking))
      )
      .on("postgres_changes", { event: "DELETE", schema: "public", table: "bookings" }, (p: any) =>
        setItems((prev) => prev.filter((x) => x.id !== p.old.id))
      )
      .subscribe();
    return () => {
      try { sb.removeChannel(ch); } catch {}
    };
  }, [remote]);

  // день для экрана добавления
  async function loadDay(date?: string) {
    if (!remote || !supabase) return;
    setLoading(true);
    setError(null);
    try {
      let q = supabase.from("bookings").select("id,date,room,start,end,teacher,type,note").order("start", { ascending: true });
      if (date) q = q.eq("date", date);
      const { data, error } = await q;
      if (error) throw error;
      setItems((data ?? []) as Booking[]);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  // чанк для обзора
  async function loadChunk(fromDate: string, append: boolean, limit = CHUNK_LIMIT): Promise<{ received: number; lastDate: string | null }> {
    if (!remote || !supabase) return { received: 0, lastDate: null };
    setError(null);
    try {
      const { data, error } = await supabase
        .from("bookings")
        .select("id,date,room,start,end,teacher,type,note")
        .gte("date", fromDate)
        .order("date", { ascending: true })
        .order("start", { ascending: true })
        .limit(limit);
      if (error) throw error;
      const rows = (data ?? []) as Booking[];
      const received = rows.length;
      const lastDate = received ? rows[received - 1].date : null;
      setItems((prev) => (append ? mergeUnique(prev, rows) : rows));
      return { received, lastDate };
    } catch (e: any) {
      setError(e?.message || "Не удалось загрузить");
      return { received: 0, lastDate: null };
    }
  }

  // отчёт «Индива» за месяц
  async function fetchIndivaMonth(ym: string): Promise<Booking[]> {
    const { start, end } = monthStartEnd(ym);
    if (!remote || !supabase) {
      return items.filter((b) => b.type === "Индива" && b.date >= start && b.date <= end);
    }
    const { data, error } = await supabase
      .from("bookings")
      .select("id,date,room,start,end,teacher,type,note")
      .eq("type", "Индива")
      .gte("date", start)
      .lte("date", end);
    if (error) throw error;
    return (data ?? []) as Booking[];
  }

  async function add(b: Booking) {
    if (!remote || !supabase) { setItems((prev) => upsertById(prev, b)); return; }
    const { error, data } = await supabase.from("bookings").insert(b).select().single();
    if (error) throw error;
    setItems((prev) => upsertById(prev, data as Booking));
  }

  async function remove(id: string) {
    if (!remote || !supabase) { setItems((prev) => prev.filter((x) => x.id !== id)); return; }
    const { error } = await supabase.from("bookings").delete().eq("id", id);
    if (error) throw error;
    setItems((prev) => prev.filter((x) => x.id !== id));
  }

  return { items, loading, error, remote, loadDay, loadChunk, fetchIndivaMonth, add, remove } as const;
}

// ===================== APP =====================
export default function App() {
  const [route, setRoute] = useState<"home" | "add" | "overview" | "manage">("home");
  const [date, setDate] = useState<string>(dateTodayString());
  const [room, setRoom] = useState<Room>("Белый");
  const { items: bookings, error, remote, loadDay, loadChunk, fetchIndivaMonth, add, remove } = useBookingsStore();

  const [adminUnlocked, setAdminUnlocked] = useState(false);
  const [showPwd, setShowPwd] = useState(false);

  useEffect(() => {
    if (route === "add") loadDay(date);
  }, [route, date]);

  return (
    <div className="min-h-screen bg-neutral-900 text-neutral-100 antialiased">
      <header className="sticky top-0 z-30 border-b border-neutral-800/80 bg-neutral-900/80 backdrop-blur supports-[backdrop-filter]:bg-neutral-900/60">
        <div className="mx-auto max-w-6xl px-4 py-3 flex items-center gap-3">
          {route !== "home" && (
            <button
              onClick={() => setRoute("home")}
              className="inline-flex items-center gap-2 rounded-xl border border-neutral-700/60 px-3 py-2 text-sm hover:bg-neutral-800 active:scale-[.99]"
            >
              <ArrowLeft className="h-4 w-4" />
              Назад
            </button>
          )}
          <div className="ml-auto flex items-center gap-3 text-sm opacity-80">
            <span className={`rounded-md border px-2 py-0.5 text-xs ${remote ? "border-emerald-600/40 text-emerald-300" : "border-neutral-600/40 text-neutral-300"}`}>
              {remote ? "Supabase" : "Local"}
            </span>
          </div>
        </div>
        {error && <div className="mx-auto max-w-6xl px-4 pb-3 text-xs text-rose-400">Ошибка: {error}</div>}
      </header>

      {route === "home" && (
        <HomeScreen
          onAdd={() => setRoute("add")}
          onOverview={() => setRoute("overview")}
          onManage={() => setShowPwd(true)}
        />
      )}

      {route === "add" && (
        <AddScreen
          date={date}
          setDate={setDate}
          room={room}
          setRoom={setRoom}
          bookings={bookings}
          onSaveBooking={async (b) => add(b)}
        />
      )}

      {route === "overview" && (
        <OverviewScreen bookings={bookings} loadChunk={loadChunk} onDelete={async (id) => remove(id)} />
      )}

      {route === "manage" && adminUnlocked && (
        <ManageScreen fetchIndivaMonth={fetchIndivaMonth} />
      )}

      {showPwd && (
        <PasswordModal
          onClose={() => setShowPwd(false)}
          onSuccess={() => { setAdminUnlocked(true); setShowPwd(false); setRoute("manage"); }}
        />
      )}

      <footer className="border-t border-neutral-800/80">
        <div className="mx-auto max-w-6xl px-4 py-4 text-xs text-neutral-400 flex items-center justify-between">
          <span>Студия танцев · бронирование залов</span>
          <span>{remote ? "Общий календарь (Supabase)" : "Локальный режим"}</span>
        </div>
      </footer>
    </div>
  );
}

// ===================== Экраны =====================
function HomeScreen({ onAdd, onOverview, onManage }: { onAdd: () => void; onOverview: () => void; onManage: () => void }) {
  return (
    <main className="mx-auto max-w-6xl px-4 py-12">
      <h1 className="text-2xl md:text-3xl font-semibold tracking-tight">Панель студии</h1>
      <p className="mt-2 text-neutral-400">Быстрое бронирование залов и обзор занятости.</p>
      <div className="mt-8 grid gap-4 sm:grid-cols-3">
        <PrimaryCard title="Добавить занятие" icon={<Plus className="h-6 w-6" />} onClick={onAdd} description="Перейти к бронированию выбранного зала." />
        <PrimaryCard title="Занятость залов" icon={<Eye className="h-6 w-6" />} onClick={onOverview} description="Открыть обзор занятости по залам." />
        <PrimaryCard title="Управление" icon={<Lock className="h-6 w-6" />} onClick={onManage} description="Статистика по «Индива» — доступ по паролю." />
      </div>
    </main>
  );
}
function PrimaryCard({ title, description, icon, onClick }: { title: string; description: string; icon: React.ReactNode; onClick: () => void; }) {
  return (
    <button onClick={onClick} className="group relative overflow-hidden rounded-2xl border border-neutral-800 bg-neutral-900/60 p-6 text-left transition hover:border-neutral-700 hover:bg-neutral-800/60 active:scale-[.995]">
      <div className="flex items-center justify-between">
        <div className="text-lg font-medium">{title}</div>
        <div className="rounded-xl border border-neutral-700/60 bg-neutral-800/60 p-3">{icon}</div>
      </div>
      <p className="mt-3 text-sm text-neutral-400">{description}</p>
    </button>
  );
}

// ---------- Добавить занятие ----------
function AddScreen({
  date, setDate, room, setRoom, bookings, onSaveBooking,
}: {
  date: string; setDate: (v: string) => void;
  room: Room; setRoom: (r: Room) => void;
  bookings: Booking[]; onSaveBooking: (b: Booking) => void | Promise<void>;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [form, setForm] = useState<{ teacher?: Teacher; type?: LessonType; note?: string }>({});
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollFocusMode = useRef<"move" | "resize-top" | "resize-bottom" | null>(null);

  const isInsidePanel = (el: EventTarget | null) => !!(el as HTMLElement | null)?.closest?.('[data-kind="panel"]');

  // TAP vs SCROLL
  const tapRef = useRef<{ startX:number; startY:number; moved:boolean } | null>(null);
  function onCanvasPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (isInsidePanel(e.target)) return;
    if ((e as any).button !== undefined && (e as any).button !== 0) return;
    setSaveErr(null);
    tapRef.current = { startX: e.clientX, startY: e.clientY, moved: false };
  }
  function onCanvasPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const tap = tapRef.current; if (!tap) return;
    const dx = Math.abs(e.clientX - tap.startX);
    const dy = Math.abs(e.clientY - tap.startY);
    if (dx > 6 || dy > 6) tap.moved = true;
  }
  function onCanvasPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const tap = tapRef.current;
    if (!tap || tap.moved) { tapRef.current = null; return; }
    if (isInsidePanel(e.target)) { tapRef.current = null; return; }

    const cont = scrollRef.current;
    if (!cont) { tapRef.current = null; return; }

    const rect = cont.getBoundingClientRect();
    const y = e.clientY - rect.top + cont.scrollTop;
    const minutesFromStart = START_MIN + y / PX_PER_MIN;
    const start = clamp(snapToStep(minutesFromStart), START_MIN, END_MIN - MIN_DURATION);
    const end = clamp(start + DEFAULT_DURATION, start + MIN_DURATION, END_MIN);
    setDraft({ id: `draft-${genId()}`, date, room, start, end });
    setForm({});
    tapRef.current = null;
  }

  const dayRoomBookings = useMemo(
    () => bookings.filter(b => b.date === date && b.room === room).sort((a,b)=>a.start-b.start),
    [bookings, date, room]
  );

  // автопрокрутка к черновику
  useEffect(() => {
    if (!draft) return;
    const cont = scrollRef.current; if (!cont) return;
    const top = (draft.start - START_MIN) * PX_PER_MIN;
    const bottom = (draft.end - START_MIN) * PX_PER_MIN;
    const viewTop = cont.scrollTop;
    const viewBottom = viewTop + cont.clientHeight;
    const padPx = 80;
    const mode = scrollFocusMode.current;

    let newScroll = viewTop;

    if (mode === "resize-top") {
      if (top < viewTop + padPx) newScroll = Math.max(0, top - padPx);
    } else if (mode === "resize-bottom") {
      if (bottom > viewBottom - padPx) newScroll = bottom + padPx - cont.clientHeight;
    } else if (mode === "move") {
      const mid = (top + bottom) / 2;
      if (mid < viewTop + padPx) newScroll = Math.max(0, mid - padPx);
      else if (mid > viewBottom - padPx) newScroll = mid + padPx - cont.clientHeight;
    } else {
      if (bottom > viewBottom - padPx) newScroll = bottom + padPx - cont.clientHeight;
      else if (top < viewTop + padPx) newScroll = Math.max(0, top - padPx);
    }

    if (newScroll !== viewTop) cont.scrollTo({ top: newScroll, behavior: mode ? "auto" : "smooth" });
  }, [draft]);

  const isDraftValid = useMemo(() => {
    if (!draft) return false;
    const duration = draft.end - draft.start;
    if (duration < MIN_DURATION) return false;
    for (const b of dayRoomBookings) {
      if (draft.end === b.start || draft.start === b.end) continue; // впритык
      if (overlaps(draft.start, draft.end, b.start, b.end)) return false;
    }
    return true;
  }, [draft, dayRoomBookings]);

  async function saveDraft() {
    if (!draft || !isDraftValid || !form.teacher || !form.type) return;
    const booking: Booking = {
      id: (crypto as any)?.randomUUID?.() ?? genId(),
      date: draft.date,
      room: draft.room,
      start: draft.start,
      end: draft.end,
      teacher: form.teacher,
      type: form.type,
      note: form.note?.trim() || undefined,
    };
    try {
      await onSaveBooking(booking);
      setDraft(null);
      setForm({});
      setSaveErr(null);
    } catch (e: any) {
      setSaveErr(e?.message || "Не удалось сохранить запись");
    }
  }
  function cancelDraft() { setDraft(null); setForm({}); }

  type DragMode = null | "move" | "resize-top" | "resize-bottom";
  const dragState = useRef<{ mode: DragMode; startY: number; startStart: number; startEnd: number; } | null>(null);

  function onDraftPointerDown(e: React.PointerEvent, mode: DragMode) {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (!draft) return;
    dragState.current = { mode, startY: e.clientY, startStart: draft.start, startEnd: draft.end };
    scrollFocusMode.current = mode;
    if (mode === "resize-top" || mode === "resize-bottom") {
      try { (navigator as any).vibrate?.(10); } catch {}
    }
  }
  function onDraftPointerMove(e: React.PointerEvent) {
    const st = dragState.current; if (!st || !draft) return;
    const dy = e.clientY - st.startY;
    const dmin = Math.round(dy / PX_PER_MIN);
    if (st.mode === "move") {
      let newStart = snapToStep(st.startStart + dmin);
      const duration = st.startEnd - st.startStart;
      newStart = clamp(newStart, START_MIN, END_MIN - duration);
      const newEnd = newStart + duration;
      setDraft({ ...draft, start: newStart, end: newEnd });
    } else if (st.mode === "resize-top") {
      let newStart = snapToStep(st.startStart + dmin);
      newStart = clamp(newStart, START_MIN, st.startEnd - MIN_DURATION);
      setDraft({ ...draft, start: newStart });
    } else if (st.mode === "resize-bottom") {
      let newEnd = snapToStep(st.startEnd + dmin);
      newEnd = clamp(newEnd, draft.start + MIN_DURATION, END_MIN);
      setDraft({ ...draft, end: newEnd });
    }
  }
  function onDraftPointerUp(e: React.PointerEvent) {
    if (dragState.current) {
      try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch {}
      dragState.current = null;
    }
    scrollFocusMode.current = null;
  }

  // мобильность
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const cb = () => setIsMobile(mq.matches);
    cb();
    mq.addEventListener("change", cb);
    return () => mq.removeEventListener("change", cb);
  }, []);

  // панель подробностей: открывать только по нажатию на тело черновика
  const [detailsOpen, setDetailsOpen] = useState(false);

  const columnHeight = DAY_MIN * PX_PER_MIN;

  return (
    <main className="mx-auto max-w-6xl px-4 sm:py-6 py-3">
      <div className="mb-2 sm:mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <LabeledField label="Дата">
          <div className="relative">
            <CalendarIcon className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-neutral-500" />
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="w-full rounded-xl border border-neutral-700 bg-neutral-800/80 px-9 py-2 text-sm outline-none focus:border-neutral-600" />
          </div>
        </LabeledField>
        <LabeledField label="Зал">
          <div className="relative">
            <ChevronDown className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-neutral-500" />
            <select value={room} onChange={(e) => setRoom(e.target.value as Room)} className="w-full appearance-none rounded-xl border border-neutral-700 bg-neutral-800/80 px-3 py-2 pr-9 text-sm outline-none focus:border-neutral-600">
              {ROOMS.map((r) => (<option key={r} value={r}>{r}</option>))}
            </select>
          </div>
        </LabeledField>
        <div className="flex items-end"><div className="text-xs text-neutral-500">В режиме добавления показывается только выбранный зал.</div></div>
      </div>

      <div className="relative rounded-2xl border border-neutral-800 bg-neutral-900/60">
        <div className="grid grid-cols-[72px_1fr] border-b border-neutral-800">
          <div className="px-2 py-2 text-xs text-neutral-500">Время</div>
          <div className="flex items-center justify-between px-3 py-2 text-sm text-neutral-300">
            <div className="font-medium">Зал: {room}</div>
            <div className="text-neutral-500">Тап/клик — черновик на 60 минут. Перетягивайте для коррекции.</div>
          </div>
        </div>

        <div
          ref={scrollRef}
          className="relative h-[68vh] sm:h-[62vh] overflow-y-auto"
          onPointerDown={onCanvasPointerDown}
          onPointerMove={onCanvasPointerMove}
          onPointerUp={onCanvasPointerUp}
        >
          <div className="grid grid-cols-[72px_1fr]" style={{ height: columnHeight }}>
            {/* Левая колонка + сетка */}
            <div className="relative border-r border-neutral-800" style={{ backgroundImage: "repeating-linear-gradient(to bottom, rgba(255,255,255,0.06) 0, rgba(255,255,255,0.06) 1px, transparent 1px, transparent 20px)" }}>
              {Array.from({ length: (END_MIN - START_MIN) / 60 + 1 }).map((_, i) => {
                const hm = START_MIN + i * 60; const top = (hm - START_MIN) * PX_PER_MIN;
                return (
                  <div key={i} className="absolute left-0 right-0" style={{ top }}>
                    <div className="border-t border-dashed border-neutral-700/70" />
                    <div className="absolute left-0 right-0 -translate-y-1/2">
                      <div className="flex items-center gap-2 px-2">
                        <div className="w-12 text-right text-xs text-neutral-400 tabular-nums">{m2hm(hm)}</div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Колонка зала */}
            <div className="relative" style={{ backgroundImage: "repeating-linear-gradient(to bottom, rgba(255,255,255,0.06) 0, rgba(255,255,255,0.06) 1px, transparent 1px, transparent 20px)" }}>
              {Array.from({ length: (END_MIN - START_MIN) / 60 + 1 }).map((_, i) => {
                const hm = START_MIN + i * 60; const top = (hm - START_MIN) * PX_PER_MIN;
                return (<div key={i} className="absolute left-0 right-0" style={{ top }}><div className="border-t border-dashed border-neutral-700/70" /></div>);
              })}

              {/* Сохранённые */}
              {dayRoomBookings.map((b) => (<Block key={b.id} booking={b} />))}

              {/* Черновик */}
              {draft && (
                <DraftBlock
                  draft={draft}
                  valid={isDraftValid}
                  onPointerDown={onDraftPointerDown}
                  onPointerMove={onDraftPointerMove}
                  onPointerUp={onDraftPointerUp}
                  gridRef={scrollRef}
                  form={form}
                  setForm={setForm}
                  onSave={saveDraft}
                  onCancel={cancelDraft}
                  detailsOpen={detailsOpen}
                  setDetailsOpen={setDetailsOpen}
                />
              )}
            </div>
          </div>
        </div>
      </div>

      {saveErr && <div className="mt-3 rounded-lg border border-rose-700/60 bg-rose-900/30 p-2 text-xs text-rose-200">{saveErr}</div>}
    </main>
  );
}

function LabeledField({ label, children }: { label: string; children: React.ReactNode; }) {
  return (
    <label className="block">
      <div className="mb-1 text-xs uppercase tracking-wide text-neutral-400">{label}</div>
      {children}
    </label>
  );
}
function Block({ booking }: { booking: Booking }) {
  const top = (booking.start - START_MIN) * PX_PER_MIN;
  const height = (booking.end - booking.start) * PX_PER_MIN;
  return (
    <div
      data-kind="block"
      className="pointer-events-none absolute left-3 right-3 rounded-lg border border-emerald-500/30 bg-emerald-500/15 px-3 py-2 text-sm"
      style={{ top, height }}
      title={`${booking.room} • ${m2hm(booking.start)}–${m2hm(booking.end)} • ${booking.teacher} • ${booking.type}${booking.note ? " — " + booking.note : ""}`}
    >
      <div className="flex items-center justify-between text-emerald-200/90">
        <div className="font-medium">{m2hm(booking.start)}–{m2hm(booking.end)}</div>
        <div className="text-xs">{booking.type}</div>
      </div>
      <div className="mt-1 text-xs text-emerald-100/80">{booking.teacher}{booking.note ? ` · ${booking.note}` : ""}</div>
    </div>
  );
}

// ---------- Черновик + панель ----------
function DraftBlock({
  draft, valid, onPointerDown, onPointerMove, onPointerUp, gridRef,
  form, setForm, onSave, onCancel, detailsOpen, setDetailsOpen,
}: {
  draft: Draft;
  valid: boolean;
  onPointerDown: (e: React.PointerEvent, mode: "move" | "resize-top" | "resize-bottom") => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: (e: React.PointerEvent) => void;
  gridRef: React.RefObject<HTMLDivElement>;
  form: { teacher?: Teacher; type?: LessonType; note?: string };
  setForm: React.Dispatch<React.SetStateAction<{ teacher?: Teacher; type?: LessonType; note?: string }>>;
  onSave: () => void | Promise<void>;
  onCancel: () => void;
  detailsOpen: boolean;
  setDetailsOpen: (v: boolean) => void;
}) {
  const top = (draft.start - START_MIN) * PX_PER_MIN;
  const height = (draft.end - draft.start) * PX_PER_MIN;

  // моб. брейкпоинт
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const cb = () => setIsMobile(mq.matches);
    cb();
    mq.addEventListener("change", cb);
    return () => mq.removeEventListener("change", cb);
  }, []);

  // позиция панели (desktop)
  const [panelTop, setPanelTop] = useState<number>(0);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  useEffect(() => {
    const el = gridRef.current; if (!el) return;
    const handler = () => setScrollTop(el.scrollTop);
    handler(); el.addEventListener("scroll", handler, { passive: true } as any);
    return () => el.removeEventListener("scroll", handler as any);
  }, [gridRef]);

  useEffect(() => {
    if (isMobile) return;
    const cont = gridRef.current; if (!cont) return;
    const y = top - scrollTop;
    const approxPanelH = panelRef.current ? panelRef.current.offsetHeight : 220;
    const baseTop = y + height / 2 - approxPanelH / 2;
    const clampedTop = clamp(baseTop, 8, cont.clientHeight - approxPanelH - 8);
    setPanelTop(scrollTop + clampedTop);
  }, [top, height, scrollTop, gridRef, isMobile]);

  // подсказка «Нажмите по блоку…»
  const [hintShown, setHintShown] = useState(false);
  useEffect(() => {
    if (!detailsOpen) {
      setHintShown(false);
      const a = setTimeout(() => setHintShown(true), 20);
      const b = setTimeout(() => setHintShown(false), 2800);
      return () => { clearTimeout(a); clearTimeout(b); };
    } else {
      setHintShown(false);
    }
  }, [detailsOpen, draft.id]);

  const [activeHandle, setActiveHandle] = useState<"top" | "bottom" | null>(null);
  const buzz = () => { try { (navigator as any).vibrate?.(12); } catch {} };

  // панорамирование расписания пальцем по телу
  const panState = useRef<{ startY: number; startScroll: number; moved: boolean } | null>(null);
  function onPanDown(e: React.PointerEvent) {
    e.stopPropagation();
    const el = gridRef.current; if (!el) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    panState.current = { startY: e.clientY, startScroll: el.scrollTop, moved: false };
  }
  function onPanMove(e: React.PointerEvent) {
    const st = panState.current; if (!st) return;
    const el = gridRef.current; if (!el) return;
    const dy = e.clientY - st.startY;
    if (Math.abs(dy) > 6) st.moved = true;
    const max = el.scrollHeight - el.clientHeight;
    el.scrollTop = clamp(st.startScroll - dy, 0, max);
  }
  function onPanUp(e: React.PointerEvent) {
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch {}
    const wasTap = !!panState.current && !panState.current.moved;
    panState.current = null;
    if (wasTap) setDetailsOpen(true);
  }

  const draftEl = (
    <div
      data-kind="block"
      className={`absolute left-3 right-3 select-none rounded-lg border px-3 text-sm shadow-lg ${valid ? "border-sky-400/40 bg-sky-400/10" : "border-rose-500/50 bg-rose-500/10"}`}
      style={{ top, height, touchAction: "none" as any }}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => { onPointerUp(e); setActiveHandle(null); }}
    >
      {/* Верхняя ручка */}
      <div
        role="separator"
        className="absolute inset-x-0 top-0 z-30 h-8 sm:h-6 cursor-ns-resize"
        style={{ touchAction: "none" as any }}
        onPointerDown={(e) => { setActiveHandle("top"); buzz(); onPointerDown(e, "resize-top"); }}
        onPointerUp={() => setActiveHandle(null)}
        title="Растянуть сверху"
      >
        <div className={`absolute inset-x-2 top-0 h-[4px] sm:h-[3px] rounded-full border ${activeHandle === "top" ? "bg-sky-400/60 border-sky-300" : "bg-sky-400/30 border-sky-400/50"}`} />
      </div>

      {/* Нижняя ручка */}
      <div
        role="separator"
        className="absolute inset-x-0 bottom-0 z-30 h-8 sm:h-6 cursor-ns-resize"
        style={{ touchAction: "none" as any }}
        onPointerDown={(e) => { setActiveHandle("bottom"); buzz(); onPointerDown(e, "resize-bottom"); }}
        onPointerUp={() => setActiveHandle(null)}
        title="Растянуть снизу"
      >
        <div className={`absolute inset-x-2 bottom-0 h-[4px] sm:h-[3px] rounded-full border ${activeHandle === "bottom" ? "bg-sky-400/60 border-sky-300" : "bg-sky-400/30 border-sky-400/50"}`} />
      </div>

      {/* Контент */}
      <div className="pointer-events-none mt-2 mb-2">
        <div className="flex items-center justify-between text-sky-200/90">
          <div className="font-medium">{m2hm(draft.start)}–{m2hm(draft.end)}</div>
          <div className="text-xs uppercase tracking-wide opacity-80">Черновик</div>
        </div>
        <div className="mt-1 text-xs text-neutral-200/90">Растягивайте за верх/низ; тело — прокрутка</div>
      </div>

      {!detailsOpen && (
        <div className={`pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-20 transition-all duration-300 ease-out ${hintShown ? 'opacity-100 translate-y-0 scale-100' : 'opacity-0 translate-y-1 scale-95'}`}>
          <div className="rounded-full border border-neutral-600/60 bg-neutral-800/80 px-3 py-1 text-[11px] text-neutral-200 shadow">
            Нажмите по блоку, чтобы открыть детали
          </div>
        </div>
      )}

      {/* Зона панорамирования */}
      <div
        className="absolute inset-x-0 top-4 bottom-4 z-10 cursor-default"
        style={{ touchAction: "none" as any }}
        onPointerDown={onPanDown}
        onPointerMove={onPanMove}
        onPointerUp={onPanUp}
        title="Прокрутка расписания"
      />
    </div>
  );

  // панели
  const desktopPanel = (
    <div
      data-kind="panel"
      ref={panelRef}
      className="pointer-events-auto absolute z-20 w-[280px] rounded-xl border border-neutral-700/70 bg-neutral-900/95 p-3 shadow-2xl backdrop-blur"
      style={{ top: panelTop, right: 12 }}
    >
      <PanelContent canSave={valid && !!form.teacher && !!form.type} form={form} setForm={setForm} onSave={onSave} onCancel={onCancel} draft={draft} onClose={() => setDetailsOpen(false)} />
    </div>
  );
  const mobilePanel = (
    <div className="fixed inset-x-0 bottom-0 z-40 pointer-events-auto">
      <div
        data-kind="panel"
        onPointerDownCapture={(e) => e.stopPropagation()}
        onPointerUpCapture={(e) => e.stopPropagation()}
        onPointerMoveCapture={(e) => e.stopPropagation()}
        className="mx-auto max-w-md rounded-t-2xl border border-neutral-700/70 bg-neutral-900/95 shadow-2xl backdrop-blur p-3 pb-[env(safe-area-inset-bottom)] h-[50vh] overflow-y-auto"
      >
        <div className="mx-auto mb-2 h-1.5 w-10 rounded-full bg-neutral-700/80" />
        <div className="mb-2 flex items-center justify-between text-sm">
          <div className="font-medium text-neutral-200">Детали брони</div>
          <button onClick={() => setDetailsOpen(false)} className="text-xs text-neutral-400 underline underline-offset-4">Свернуть</button>
        </div>
        <PanelContent canSave={valid && !!form.teacher && !!form.type} form={form} setForm={setForm} onSave={onSave} onCancel={onCancel} draft={draft} onClose={() => setDetailsOpen(false)} />
      </div>
    </div>
  );

  return (
    <>
      {draftEl}
      {detailsOpen ? (isMobile ? mobilePanel : desktopPanel) : null}
    </>
  );
}

function PanelContent({
  canSave, form, setForm, onSave, onCancel, draft, onClose,
}: {
  canSave: boolean;
  form: { teacher?: Teacher; type?: LessonType; note?: string };
  setForm: React.Dispatch<React.SetStateAction<{ teacher?: Teacher; type?: LessonType; note?: string }>>;
  onSave: () => void | Promise<void>;
  onCancel: () => void;
  draft: Draft;
  onClose: () => void;
}) {
  return (
    <>
      <div className="mb-2 flex items-center justify-between text-sm">
        <div className="text-xs text-neutral-500">{m2hm(draft.start)}–{m2hm(draft.end)}</div>
      </div>
      <div className="grid gap-2">
        <label className="text-xs text-neutral-400">Педагог</label>
        <select value={form.teacher ?? ""} onChange={(e) => setForm((f) => ({ ...f, teacher: e.target.value as Teacher }))} className="w-full rounded-lg border border-neutral-700 bg-neutral-800/80 px-2 py-2 text-sm outline-none focus:border-neutral-600">
          <option value="" disabled>Выберите педагога</option>
          {TEACHERS.map((t) => (<option key={t} value={t}>{t}</option>))}
        </select>

        <label className="mt-2 text-xs text-neutral-400">Тип</label>
        <select value={form.type ?? ""} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value as LessonType }))} className="w-full rounded-lg border border-neutral-700 bg-neutral-800/80 px-2 py-2 text-sm outline-none focus:border-neutral-600">
          <option value="" disabled>Выберите тип</option>
          {TYPES.map((t) => (<option key={t} value={t}>{t}</option>))}
        </select>

        <label className="mt-2 text-xs text-neutral-400">Заметка (опционально)</label>
        <input type="text" maxLength={80} placeholder="Например: пробное, замена и т.п." value={form.note ?? ""} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} className="w-full rounded-lg border border-neutral-700 bg-neutral-800/80 px-3 py-2 text-sm outline-none placeholder:text-neutral-500 focus:border-neutral-600" />
      </div>

      <div className="mt-3 flex items-center gap-2">
        <button onClick={onSave} disabled={!canSave} className={`inline-flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition ${canSave ? "bg-sky-500 text-white hover:bg-sky-400 active:scale-[.99]" : "cursor-not-allowed bg-neutral-700/70 text-neutral-300"}`}>
          <Save className="h-4 w-4" /> Сохранить
        </button>
        <button onClick={onCancel} className="inline-flex items-center justify-center gap-2 rounded-lg border border-neutral-700 px-3 py-2 text-sm text-neutral-200 hover:bg-neutral-800 active:scale-[.99]">
          <X className="h-4 w-4" /> Отмена
        </button>
      </div>

      <div className="mt-2 text-right">
        <button onClick={onClose} className="text-xs text-neutral-400 underline underline-offset-4">Свернуть</button>
      </div>
    </>
  );
}

// ---------- «Занятость залов» ----------
function OverviewScreen({
  bookings, loadChunk, onDelete,
}: {
  bookings: Booking[];
  loadChunk: (fromDate: string, append: boolean, limit?: number) => Promise<{ received: number; lastDate: string | null }>;
  onDelete: (id: string) => void | Promise<void>;
}) {
  const today = dateTodayString();

  const [bootstrapped, setBootstrapped] = useState(false);
  const [cursorDate, setCursorDate] = useState<string>(today);
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // первый чанк
  useEffect(() => {
    let mounted = true;
    (async () => {
      const { received, lastDate } = await loadChunk(today, false, CHUNK_LIMIT);
      if (!mounted) return;
      setBootstrapped(true);
      if (received > 0 && lastDate) {
        setCursorDate(addDaysStr(lastDate, 1));
        setHasMore(true);
      } else {
        setHasMore(false);
      }
    })();
    return () => { mounted = false; };
  }, [loadChunk, today]);

  // бесконечная прокрутка (аккуратно с ref)
  useEffect(() => {
    if (!bootstrapped || !hasMore) return;
    const target = sentinelRef.current;
    if (!target) return;

    let cancelled = false;
    const obs = new IntersectionObserver(async (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting || cancelled) continue;
        obs.unobserve(entry.target);

        setLoadingMore(true);
        const { received, lastDate } = await loadChunk(cursorDate, true, CHUNK_LIMIT);
        if (cancelled) return;

        if (received > 0 && lastDate) {
          setCursorDate(addDaysStr(lastDate, 1));
          setHasMore(true);
          setLoadingMore(false);

          requestAnimationFrame(() => {
            const nextTarget = sentinelRef.current;
            if (!cancelled && nextTarget) obs.observe(nextTarget);
          });
        } else {
          setHasMore(false);
          setLoadingMore(false);
        }
      }
    }, { rootMargin: "600px 0px" });

    obs.observe(target);
    return () => { cancelled = true; obs.disconnect(); };
  }, [bootstrapped, hasMore, cursorDate, loadChunk]);

  // секции по датам (только будущие) и только занятые залы
  const sections = useMemo(() => {
    const map = new Map<string, Record<Room, Booking[]>>();

    for (const b of bookings) {
      if (b.date < today) continue;
      if (!map.has(b.date)) {
        map.set(b.date, { Белый: [], Серый: [], Черный: [] } as Record<Room, Booking[]>);
      }
      const day = map.get(b.date);
      if (!day) continue; // защита
      (day[b.room] ?? (day[b.room] = [])).push(b);
    }

    const dates = Array.from(map.keys()).sort((a, b) => a.localeCompare(b));

    return dates.map((d) => {
      const byRoom = map.get(d);
      const safeByRoom: Record<Room, Booking[]> = byRoom
        ? byRoom
        : { Белый: [], Серый: [], Черный: [] } as Record<Room, Booking[]>;
      (Object.keys(safeByRoom) as Room[]).forEach((r) => {
        const arr = safeByRoom[r] ?? (safeByRoom[r] = []);
        arr.sort((x, y) => x.start - y.start);
      });
      return { date: d, byRoom: safeByRoom } as { date: string; byRoom: Record<Room, Booking[]> };
    });
  }, [bookings, today]);

  function dm(dateStr: string) { return `${dateStr.slice(8, 10)}.${dateStr.slice(5, 7)}`; }

  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);
  async function confirmDelete(id: string) {
    setDeleteErr(null);
    try { await onDelete(id); } catch (e: any) { setDeleteErr(e?.message || "Не удалось удалить запись"); }
  }

  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <div className="mb-4">
        <h2 className="text-xl font-semibold">Занятые дни</h2>
        <p className="text-sm text-neutral-400">Показываются только будущие даты и только залы, где стоят брони.</p>
      </div>

      {deleteErr && <div className="mb-3 rounded-lg border border-rose-700/60 bg-rose-900/30 p-2 text-xs text-rose-200">{deleteErr}</div>}

      {sections.length === 0 ? (
        <div className="rounded-2xl border border-neutral-800 bg-neutral-900/60 p-6 text-neutral-400">Впереди нет броней.</div>
      ) : (
        <>
          <div className="space-y-8">
            {sections.map((sec, idx) => (
              <section key={sec.date} className={`pb-6 ${idx < sections.length - 1 ? "mb-6 border-b border-dashed border-neutral-800/80" : ""}`}>
                <div className="mb-3 flex items-center gap-3">
                  <div className="inline-flex items-center rounded-lg border border-neutral-700/70 bg-neutral-800/60 px-3 py-1.5 text-sm text-neutral-200">{dm(sec.date)}</div>
                  <div className="text-xs text-neutral-500">{(sec.byRoom.Белый.length + sec.byRoom.Серый.length + sec.byRoom.Черный.length) || 0} записей</div>
                </div>

                <div className="grid gap-4 md:grid-cols-3">
                  {ROOMS.map((r) => {
                    const list = sec.byRoom[r];
                    if (!list || list.length === 0) return null;
                    return (
                      <div key={r} className="rounded-2xl border border-neutral-800 bg-neutral-900/60 p-4">
                        <div className="mb-2 flex items-center justify-between"><div className="text-sm font-medium text-neutral-200">{r}</div></div>
                        <div className="flex flex-wrap gap-2">
                          {list.map((b) => (
                            <span key={b.id} className="inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs border-neutral-700 bg-neutral-800/60 text-neutral-200" title={`${m2hm(b.start)}–${m2hm(b.end)} • ${b.teacher} • ${b.type}${b.note ? " — " + b.note : ""}`}>
                              <Clock3 className="h-3 w-3 opacity-70" /> {m2hm(b.start)}–{m2hm(b.end)}
                              <span className="opacity-70">•</span><span>{b.teacher}</span>
                              <span className="opacity-70">•</span><span className="text-neutral-300">{b.type}</span>
                              <DeleteChipControls id={b.id} pendingDeleteId={pendingDeleteId} setPendingDeleteId={setPendingDeleteId} confirmDelete={confirmDelete} />
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>

          {hasMore && (
            <div ref={sentinelRef} className="py-8 text-center text-xs text-neutral-500">
              {loadingMore ? "Загружаем ещё даты…" : "Прокрутите вниз, чтобы увидеть следующие даты"}
            </div>
          )}
        </>
      )}
    </main>
  );
}

function DeleteChipControls({
  id, pendingDeleteId, setPendingDeleteId, confirmDelete,
}: {
  id: string; pendingDeleteId: string | null; setPendingDeleteId: (v: string | null) => void; confirmDelete: (id: string) => void | Promise<void>;
}) {
  return pendingDeleteId === id ? (
    <span className="ml-2 inline-flex items-center gap-1">
      <button type="button" onClick={async (e) => { e.stopPropagation(); await confirmDelete(id); setPendingDeleteId(null); }} className="inline-flex items-center rounded-md border border-rose-600 px-2 py-[2px] text-[10px] hover:bg-rose-700/30" title="Подтвердить удаление">Да</button>
      <button type="button" onClick={(e) => { e.stopPropagation(); setPendingDeleteId(null); }} className="inline-flex items-center rounded-md border border-neutral-600 px-2 py-[2px] text-[10px] hover:bg-neutral-700/50" title="Отмена удаления">Нет</button>
    </span>
  ) : (
    <button type="button" onClick={(e) => { e.stopPropagation(); setPendingDeleteId(id); }} className="ml-1 inline-flex items-center rounded-md border border-neutral-600 px-1 py-[2px] text-[10px] hover:bg-neutral-700" title="Удалить бронь">
      <X className="h-3 w-3" />
    </button>
  );
}

// ---------- Управление (отчёт по «Индива») ----------
function ManageScreen({ fetchIndivaMonth }: { fetchIndivaMonth: (ym: string) => Promise<Booking[]>; }) {
  const [ym, setYm] = useState<string>(ymNow());
  const [rows, setRows] = useState<Array<{ teacher: Teacher; count: number }>>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    setLoading(true); setErr(null);
    try {
      const list = await fetchIndivaMonth(ym);
      const map = new Map<Teacher, number>();
      for (const t of TEACHERS) map.set(t as Teacher, 0);
      for (const b of list) if (b.type === "Индива") map.set(b.teacher, (map.get(b.teacher) ?? 0) + 1);
      const arr = Array.from(map.entries()).map(([teacher, count]) => ({ teacher, count })).filter(r => r.count > 0).sort((a, b) => b.count - a.count || a.teacher.localeCompare(b.teacher));
      setRows(arr);
    } catch (e: any) {
      setErr(e?.message || "Не удалось загрузить отчёт");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); }, [ym]); // eslint-disable-line react-hooks/exhaustive-deps

  const { start, end } = monthStartEnd(ym);

  return (
    <main className="mx-auto max-w-4xl px-4 py-6">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold">Управление · Индива по месяцам</h2>
          <p className="text-sm text-neutral-400">Период: {start} — {end}</p>
        </div>
        <div className="relative w-full sm:w-[220px]">
          <CalendarIcon className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-neutral-500" />
          <input type="month" value={ym} onChange={(e) => setYm(e.target.value)} className="w-full rounded-xl border border-neutral-700 bg-neutral-800/80 pl-9 pr-3 py-2 text-sm outline-none focus:border-neutral-600" />
        </div>
      </div>

      {err && <div className="mb-3 rounded-lg border border-rose-700/60 bg-rose-900/30 p-2 text-xs text-rose-200">{err}</div>}

      <div className="rounded-2xl border border-neutral-800 bg-neutral-900/60">
        <div className="border-b border-neutral-800 px-4 py-2 text-sm text-neutral-400">Сводка по типу «Индива»</div>
        {loading ? (
          <div className="px-4 py-6 text-sm text-neutral-400">Загрузка…</div>
        ) : rows.length === 0 ? (
          <div className="px-4 py-6 text-sm text-neutral-400">В этом месяце ещё нет занятий «Индива».</div>
        ) : (
          <ul className="divide-y divide-neutral-800">
            {rows.map((r) => (
              <li key={r.teacher} className="flex items-center justify-between px-4 py-3">
                <span className="text-neutral-200">{r.teacher}</span>
                <span className="rounded-md border border-neutral-700 bg-neutral-800/60 px-2 py-1 text-sm text-neutral-100 tabular-nums">{r.count} занятий</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}

// ---------- Модалка пароля (934) ----------
function PasswordModal({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) {
  const [val, setVal] = useState("");
  const [err, setErr] = useState<string | null>(null);

  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (val.trim() === "934") { setErr(null); onSuccess(); }
    else setErr("Неверный пароль");
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="w-[92vw] max-w-sm rounded-2xl border border-neutral-700 bg-neutral-900 p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center gap-2">
          <Lock className="h-5 w-5 text-neutral-300" />
          <div className="text-sm font-medium">Доступ к «Управление»</div>
        </div>
        <form onSubmit={submit} className="space-y-3">
          <input type="password" inputMode="numeric" pattern="[0-9]*" autoFocus placeholder="Введите пароль" value={val} onChange={(e) => setVal(e.target.value)} className="w-full rounded-xl border border-neutral-700 bg-neutral-800/80 px-3 py-2 text-sm outline-none focus:border-neutral-600" />
          {err && <div className="text-xs text-rose-400">{err}</div>}
          <div className="flex items-center gap-2 pt-1">
            <button type="submit" className="inline-flex flex-1 items-center justify-center rounded-xl bg-sky-500 px-3 py-2 text-sm font-medium text-white hover:bg-sky-400 active:scale-[.99]">Войти</button>
            <button type="button" onClick={onClose} className="inline-flex items-center justify-center rounded-xl border border-neutral-700 px-3 py-2 text-sm text-neutral-200 hover:bg-neutral-800 active:scale-[.99]">Отмена</button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ---------- Runtime-проверки ----------
(function runDevChecks() {
  try {
    console.assert(snapToStep(67, 15) === 60, "snapToStep 15->60");
    console.assert(snapToStep(74, 15) === 75, "snapToStep 15->75");
    console.assert(clamp(5, 10, 20) === 10, "clamp lower");
    console.assert(clamp(25, 10, 20) === 20, "clamp upper");
    console.assert(snapToStep(67) === 70, "default 10min -> 70");
    console.assert(m2hm(START_MIN) === "07:00", "start label");
    const { start, end } = monthStartEnd("2025-08"); console.assert(start <= end, "monthStartEnd order");
  } catch (e) { console.warn("Dev checks failed:", e); }
})();

