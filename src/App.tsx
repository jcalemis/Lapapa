import React, { useEffect, useMemo, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import type { Session } from "@supabase/supabase-js";

// ==========================
// Supabase (usa tus credenciales provistas)
// ==========================
const SUPABASE_URL = "https://wmxzewnpjehgwbdrljwb.supabase.co"; // ref de tu anon
const SUPABASE_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndteHpld25wamVoZ3diZHJsandiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTk0NDY4MzEsImV4cCI6MjA3NTAyMjgzMX0.5X0iThKbQpVmtKsl2NHOWJRopWf7nBCV-OqRpRCrGd4";
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON);

// ==========================
// Tipos
// ==========================
type EmpId = string;
type TxType = "anticipo" | "consumo" | "prestamo" | "farmacia";
type Rol = "vendedor" | "deposito";

interface Employee {
  id: EmpId;
  nombre: string;
  sueldoBase: number; // semanal
  activo: boolean;
  rol: Rol; // vendedor o deposito
}

// Movimiento. Para préstamos se usa cuotaMonto fijo por semana (sin fechas de cronograma)
interface Tx {
  id: string;
  empleadoId: EmpId;
  tipo: TxType; // anticipo, consumo, prestamo, farmacia
  monto: number; // para prestamo: monto total del préstamo (informativo)
  fechaISO: string; // yyyy-mm-dd (fecha de creación del movimiento)
  // Solo para préstamos
  cuotaMonto?: number; // monto fijo a descontar por semana
  nota?: string;
}

// Omisión de descuento de una cuota de préstamo para una semana específica
interface SkipOverride {
  id: string;
  prestamoId: string; // Tx.id del préstamo
  semanaFinISO: string; // SÁBADO de la semana donde se omite
  motivo: string;
  fechaISO: string; // fecha en que se registró la omisión
}

interface Store {
  empleados: Employee[];
  txs: Tx[];
  overrides: SkipOverride[];
}

interface SummaryRow {
  empleadoId: EmpId;
  nombre: string;
  base: number;
  anticipos: number;
  consumos: number;
  farmacia: number;
  prestamos: number; // suma de cuotas aplicadas esta semana (cuotaMonto)
  neto: number;
}

// ==========================
// Utils
// ==========================
const uid = () => Math.random().toString(36).slice(2, 10);
const ARS = (n: number) => Number.isFinite(n) ? n.toLocaleString("es-AR", { style: "currency", currency: "ARS" }) : "—";
const ARS_MASK = (n: number, hide: boolean) => hide ? "••••" : ARS(n);

// Parseo «a la argentina»: "50.000" => 50000, "12,5" => 12.5, "1.234,56" => 1234.56
function parseARSInput(s: string): number {
  if (s == null) return NaN;
  const cleaned = String(s)
    .replace(/\s+/g, "")
    .replace(/\./g, "") // sacar separadores de miles
    .replace(/,/g, ".") // coma decimal -> punto
    .replace(/[^0-9.\-]/g, "");
  return Number(cleaned);
}
// Formateo "en vivo" para inputs: mantiene puntos de miles y coma decimal
function formatARSInput(s: string): string {
  if (!s) return "";
  // limpiar todo menos dígitos y separadores locales
  let raw = s.replace(/[^0-9.,]/g, "");
  // separar parte entera y decimal (si hay coma)
  let [entera, decimal] = raw.split(",");
  // si había puntos en la parte entera, quitarlos para recalcular miles
  entera = (entera || "").replace(/\./g, "");
  // agregar puntos de miles a la parte entera
  entera = entera.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return decimal != null ? `${entera},${decimal}` : entera;
}

function iso(d: Date) { return d.toISOString().slice(0, 10); }
function within(dateISO: string, fromISO: string, toISO: string) { return dateISO >= fromISO && dateISO <= toISO; }

function mondayOf(date: Date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay(); // 0 domingo ... 6 sábado
  const diff = (day === 0 ? -6 : 1) - day; // llevar a lunes
  d.setUTCDate(d.getUTCDate() + diff);
  return d;
}
function saturdayOf(date: Date) { const mon = mondayOf(date); const sat = new Date(mon); sat.setUTCDate(mon.getUTCDate() + 5); return sat; }
function saturdayISO(dateISO: string) { return iso(saturdayOf(new Date(dateISO+"T00:00:00Z"))); }
function weeksDiffSaturday(fromSaturdayISO: string, toSaturdayISO: string) { const a = new Date(fromSaturdayISO+"T00:00:00Z"); const b = new Date(toSaturdayISO+"T00:00:00Z"); return Math.floor((b.getTime()-a.getTime())/(7*24*3600*1000)); }

// ==========================
// Persistencia local + nube (Supabase)
// ==========================
const LS_KEY = "app-sueldos-v6"; // v6: input masking ARS + goToTab préstamos
const loadStore = (): Store => {
  const raw = localStorage.getItem(LS_KEY);
  if (raw) { try { return JSON.parse(raw) as Store; } catch {} }
  return { empleados: [], txs: [], overrides: [] };
};
const saveStore = (s: Store) => localStorage.setItem(LS_KEY, JSON.stringify(s));

async function loadCloud(session: Session | null): Promise<Store | null> {
  if (!session) return null;
  const { data, error } = await supabase.from('stores').select('data').eq('user_id', session.user.id).single();
  if (error && (error as any).code !== 'PGRST116') { console.error('[cloud load]', error); return null; }
  return (data?.data as Store) ?? null;
}
async function saveCloud(session: Session | null, s: Store) {
  if (!session) return;
  const { error } = await supabase.from('stores').upsert({ user_id: session.user.id, data: s });
  if (error) console.error('[cloud save]', error);
}

// ==========================
// Lógica pura (testeable)
// ==========================
function isOmitida(prestamoId: string, semanaFinISO: string, overrides: SkipOverride[]): SkipOverride | undefined {
  return overrides.find(o => o.prestamoId === prestamoId && o.semanaFinISO === semanaFinISO);
}

function computeResumen(store: Store, semanaDesdeISO: string, finDeSemanaISO: string): SummaryRow[] {
  const m = new Map<EmpId, { base: number; anticipos: number; consumos: number; farmacia: number; prestamos: number }>();
  for (const e of store.empleados.filter(x => x.activo)) {
    m.set(e.id, { base: Number(e.sueldoBase) || 0, anticipos: 0, consumos: 0, farmacia: 0, prestamos: 0 });
  }
  // Anticipos/Consumos/Farmacia por fecha (Lun→Sáb)
  for (const t of store.txs) {
    if (t.tipo === 'anticipo' || t.tipo === 'consumo' || t.tipo === 'farmacia') {
      if (!within(t.fechaISO, semanaDesdeISO, finDeSemanaISO)) continue;
      const row = m.get(t.empleadoId); if (!row) continue;
      if (t.tipo === 'anticipo') row.anticipos += t.monto;
      if (t.tipo === 'consumo') row.consumos += t.monto;
      if (t.tipo === 'farmacia') row.farmacia += t.monto;
    }
  }
  // Préstamos: aplicar cuota fija semanal (cuotaMonto) salvo omisión
  for (const p of store.txs) {
    if (p.tipo !== 'prestamo') continue;
    const row = m.get(p.empleadoId); if (!row) continue;
    const omit = isOmitida(p.id, finDeSemanaISO, store.overrides);
    if (omit) continue; // no se descuenta esta semana
    const cuota = Math.max(0, Number(p.cuotaMonto||0));
    row.prestamos += cuota;
  }
  return Array.from(m.entries()).map(([empleadoId, v]) => {
    const emp = store.empleados.find(e => e.id === empleadoId)!;
    const netoRaw = (Number(v.base)||0) - (Number(v.anticipos)||0) - (Number(v.consumos)||0) - (Number(v.farmacia)||0) - (Number(v.prestamos)||0);
    const neto = Number.isFinite(netoRaw) ? netoRaw : 0;
    return { empleadoId, nombre: emp.nombre, base: v.base, anticipos: v.anticipos, consumos: v.consumos, farmacia: v.farmacia, prestamos: v.prestamos, neto };
  }).sort((a,b)=>a.nombre.localeCompare(b.nombre));
}

// Cálculo agregado por préstamo hasta un sábado dado
function loanProgress(prestamo: Tx, overrides: SkipOverride[], hastaSabadoISO: string) {
  const cuota = Math.max(0, Number(prestamo.cuotaMonto||0));
  const startSaturday = saturdayISO(prestamo.fechaISO);
  const diff = weeksDiffSaturday(startSaturday, hastaSabadoISO);
  const totalWeeks = diff >= 0 ? diff + 1 : 0; // inclusive de la semana de alta
  const omittedWeeks = overrides.filter(o=> o.prestamoId===prestamo.id && o.semanaFinISO<=hastaSabadoISO).length;
  const appliedWeeks = Math.max(0, totalWeeks - omittedWeeks);
  const paid = Math.min(prestamo.monto, appliedWeeks * cuota);
  const remaining = Math.max(0, prestamo.monto - paid);
  return { cuota, startSaturday, totalWeeks, omittedWeeks, appliedWeeks, paid, remaining };
}

// ==========================
// Componente principal
// ==========================
export default function App() {
  const [store, setStore] = useState<Store>(() => loadStore());
  const [hoyISO] = useState<string>(() => iso(new Date()));
  const [tab, setTab] = useState<'semanal' | 'prestamos' | 'descuentos'>("semanal");
  // Ocultar sueldos (UI)
  const HIDE_KEY = 'app-sueldos-hide';
  const [hideSalaries, setHideSalaries] = useState<boolean>(() => localStorage.getItem(HIDE_KEY) === '1');

  // Supabase auth
  const [session, setSession] = useState<Session | null>(null);
  const [loadingCloud, setLoadingCloud] = useState<boolean>(true);
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session ?? null));
    const { data: sub } = supabase.auth.onAuthStateChange((_, sess) => setSession(sess ?? null));
    return () => sub.subscription.unsubscribe();
  }, []);

  // Persistencia local + nube
  useEffect(() => { saveStore(store); }, [store]);
  useEffect(() => {
    let mounted = true;
    (async () => {
      setLoadingCloud(true);
      const cloud = await loadCloud(session);
      if (!mounted) return;
      if (cloud) { setStore(cloud); saveStore(cloud); }
      setLoadingCloud(false);
    })();
    return () => { mounted = false; };
  }, [session]);
  useEffect(() => {
    if (!session) return;
    const t = setTimeout(() => { void saveCloud(session, store); }, 300);
    return () => clearTimeout(t);
  }, [store, session]);
  useEffect(() => { localStorage.setItem(HIDE_KEY, hideSalaries ? '1' : '0'); }, [hideSalaries]);

  // Semana seleccionada (SÁBADO de cierre)
  const [finDeSemanaISO, setFinDeSemanaISO] = useState<string>(() => iso(saturdayOf(new Date())));
  const semanaDesdeISO = useMemo(() => {
    const fin = new Date(finDeSemanaISO + "T00:00:00Z");
    const desde = new Date(fin);
    desde.setUTCDate(fin.getUTCDate() - 5); // lunes
    return iso(desde);
  }, [finDeSemanaISO]);

  // Resumen semanal por empleado (usa función pura)
  const resumen = useMemo(() => computeResumen(store, semanaDesdeISO, finDeSemanaISO), [store, semanaDesdeISO, finDeSemanaISO]);
  const totalNeto = resumen.reduce((acc, r) => acc + (Number.isFinite(r.neto) ? r.neto : 0), 0);

  // --- Self-tests (solo consola) ---
  useEffect(() => { runSelfTests(); }, []);

  return (
    <div className="min-h-screen bg-[#131d27] text-white p-6">
      <div className="max-w-6xl mx-auto grid gap-6">
        <header className="flex items-center justify-between">
          <h1 className="text-2xl md:text-3xl font-bold">Sueldos — Control semanal</h1>
          <div className="flex items-center gap-4 text-sm">
            <label className="flex items-center gap-2 select-none cursor-pointer">
              <input type="checkbox" className="scale-110" checked={hideSalaries} onChange={(e)=>setHideSalaries(e.target.checked)} />
              Ocultar sueldos
            </label>
            <span className="opacity-70">Hoy: {hoyISO}</span>
            <AccountBox session={session} loading={loadingCloud} />
          </div>
        </header>

        {/* Tabs */}
        <div className="flex gap-2">
          <button className={`px-3 py-2 rounded-lg border border-[#112e39] ${tab==='semanal'? 'bg-[#0e5f5d] text-white' : 'bg-[#130f16]/60 text-white/90 hover:bg-[#130f16]/80'}`} onClick={()=>setTab('semanal')}>Cálculo semanal</button>
          <button className={`px-3 py-2 rounded-lg border border-[#112e39] ${tab==='prestamos'? 'bg-[#0e5f5d] text-white' : 'bg-[#130f16]/60 text-white/90 hover:bg-[#130f16]/80'}`} onClick={()=>setTab('prestamos')}>Préstamos (resumen)</button>
          <button className={`px-3 py-2 rounded-lg border border-[#112e39] ${tab==='descuentos'? 'bg-[#0e5f5d] text-white' : 'bg-[#130f16]/60 text-white/90 hover:bg-[#130f16]/80'}`} onClick={()=>setTab('descuentos')}>Descuentos (vendedores)</button>
        </div>

        {tab==='semanal' ? (
          <>
            <section className="grid md:grid-cols-3 gap-4">
              <Card title="Nuevo empleado">
                <EmpleadoForm onAdd={(e)=>setStore(s=>({ ...s, empleados:[...s.empleados, e] }))} />
              </Card>

              <Card title="Registrar anticipo / consumo / préstamo / farmacia">
                <TxForm empleados={store.empleados.filter(e=>e.activo)} onAdd={(tx)=>setStore(s=>({ ...s, txs:[...s.txs, tx] }))} goToTab={(t)=>setTab(t)} />
              </Card>

              <Card title="Empleados activos">
                <EmpleadoList store={store} setStore={setStore} hideSalaries={hideSalaries} />
              </Card>
            </section>

            <Card title="Reporte semanal (para pagar fin de semana)">
              <div className="flex flex-col md:flex-row gap-3 md:items-end md:justify-between">
                <div className="flex flex-wrap items-end gap-3">
                  <div>
                    <label className="block text-sm font-medium">Fin de semana (sábado)</label>
                    <input type="date" value={finDeSemanaISO} onChange={e=>setFinDeSemanaISO(e.target.value)} className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" />
                    <p className="text-xs text-white/70">Semana (Lun→Sáb): {semanaDesdeISO} → {finDeSemanaISO}</p>
                  </div>
                  <ExportButtons store={store} resumen={resumen} semanaDesdeISO={semanaDesdeISO} finDeSemanaISO={finDeSemanaISO} />
                </div>
                <div className="text-right">
                  <div className="text-sm">Total a pagar</div>
                  <div className="text-2xl font-bold">{ARS_MASK(totalNeto, hideSalaries)}</div>
                  {hideSalaries && <div className="text-xs text-white/60">(oculto)</div>}
                </div>
              </div>

              <div className="overflow-auto mt-4">
                <table className="min-w-full text-sm">
                  <thead>
                    <tr className="bg-[#112e39]">
                      <Th>Empleado</Th>
                      <Th className="text-right">Sueldo base</Th>
                      <Th className="text-right">Anticipos</Th>
                      <Th className="text-right">Consumos</Th>
                      <Th className="text-right">Farmacia</Th>
                      <Th className="text-right">Préstamos</Th>
                      <Th className="text-right">Neto</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {resumen.map(r=> (
                      <tr key={r.empleadoId} className="border-b border-[#112e39]">
                        <Td>{r.nombre}</Td>
                        <TdRight>{ARS_MASK(r.base, hideSalaries)}</TdRight>
                        <TdRight className={r.anticipos?"text-orange-300":undefined}>{ARS(r.anticipos)}</TdRight>
                        <TdRight className={r.consumos?"text-red-300":undefined}>{ARS(r.consumos)}</TdRight>
                        <TdRight className={r.farmacia?"text-teal-300":undefined}>{ARS(r.farmacia)}</TdRight>
                        <TdRight className={r.prestamos?"text-purple-300":undefined}>{ARS(r.prestamos)}</TdRight>
                        <TdRight className="font-semibold">{ARS_MASK(r.neto, hideSalaries)}</TdRight>
                      </tr>
                    ))}
                    {resumen.length === 0 && (
                      <tr><Td colSpan={7} className="text-center py-6 text-white/60">No hay datos para la semana seleccionada.</Td></tr>
                    )}
                  </tbody>
                </table>
              </div>

              <PrestamosSemanaPanel store={store} setStore={setStore} finDeSemanaISO={finDeSemanaISO} />
            </Card>

            <Card title="Historial de movimientos (últimos 30 días)">
              <TxHistory store={store} setStore={setStore} />
            </Card>
          </>
        ) : (
          tab==='prestamos' ? (
            <Card title="Resumen de préstamos (Lun→Sáb)">
              <PrestamosResumen store={store} finDeSemanaISO={finDeSemanaISO} />
            </Card>
          ) : (
            <Card title="Descuentos para vendedores (Lun→Sáb)">
              <DescuentosVendedores store={store} resumen={resumen} semanaDesdeISO={semanaDesdeISO} finDeSemanaISO={finDeSemanaISO} />
            </Card>
          )
        )}

        <footer className="text-xs text-white/70 text-center py-8">Tus datos se guardan localmente y, si iniciás sesión, se sincronizan en la nube con Supabase. Semanas: Lunes a Sábado.</footer>
      </div>
    </div>
  );
}

// ==========================
// Componentes UI simples
// ==========================
function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-[#130f16] rounded-2xl shadow p-4 md:p-6 border border-[#112e39]">
      <h2 className="text-lg font-semibold mb-4">{title}</h2>
      {children}
    </div>
  );
}
function Th({ children, className }: React.HTMLAttributes<HTMLTableCellElement>) {
  return <th className={"text-left font-semibold px-3 py-2 "+(className||"")}>{children}</th>;
}
function Td({ children, className, ...rest }: React.TdHTMLAttributes<HTMLTableCellElement>) {
  return <td className={"px-3 py-2 "+(className||"")} {...rest}>{children}</td>;
}
function TdRight({ children, className }: { children: React.ReactNode; className?: string }) {
  return <td className={"text-right px-3 py-2 "+(className||"")}>{children}</td>;
}

// ==========================
// Formularios
// ==========================
function EmpleadoForm({ onAdd }: { onAdd: (e: Employee) => void }) {
  const [nombre, setNombre] = useState("");
  const [sueldoBaseStr, setSueldoBaseStr] = useState<string>("");
  const [rol, setRol] = useState<Rol>("vendedor");

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const base = parseARSInput(sueldoBaseStr);
    if (!nombre.trim() || !Number.isFinite(base) || base < 0) return;
    onAdd({ id: uid(), nombre: nombre.trim(), sueldoBase: base, activo: true, rol });
    setNombre("");
    setSueldoBaseStr("");
    setRol("vendedor");
  };

  return (
    <form onSubmit={submit} className="grid gap-2">
      <label className="text-sm">Nombre</label>
      <input value={nombre} onChange={e=>setNombre(e.target.value)} className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" placeholder="Ej: Emiliano" />

      <label className="text-sm">Rol</label>
      <select className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" value={rol} onChange={e=>setRol(e.target.value as Rol)}>
        <option value="vendedor">Vendedor</option>
        <option value="deposito">Depósito</option>
      </select>

      <label className="text-sm">Sueldo base semanal (ARS)</label>
      <input value={sueldoBaseStr} onChange={e=>setSueldoBaseStr(formatARSInput(e.target.value))} className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" placeholder="Ej: 50.000" />
      <button className="mt-2 bg-[#0e5f5d] text-white rounded-lg py-2 hover:opacity-90">Agregar</button>
    </form>
  );
}

function EmpleadoList({ store, setStore, hideSalaries }: { store: Store; setStore: React.Dispatch<React.SetStateAction<Store>>; hideSalaries: boolean; }) {
  const toggleActivo = (id: EmpId) => setStore(s=>({ ...s, empleados: s.empleados.map(e=> e.id===id? { ...e, activo: !e.activo } : e) }));
  const setBase = (id: EmpId, baseStr: string) => {
    const base = parseARSInput(baseStr);
    if (!Number.isFinite(base)) return;
    setStore(s=>({ ...s, empleados: s.empleados.map(e=> e.id===id? { ...e, sueldoBase: base } : e) }));
  };
  const setRolUI = (id: EmpId, rol: Rol) => setStore(s=>({ ...s, empleados: s.empleados.map(e=> e.id===id? { ...e, rol } : e) }));
  const remove = (id: EmpId) => setStore(s=>({ ...s, empleados: s.empleados.filter(e=>e.id!==id), txs: s.txs.filter(t=>t.empleadoId!==id), overrides: s.overrides.filter(o=> s.txs.find(t=>t.id===o.prestamoId)?.empleadoId !== id) }));

  return (
    <div className="grid gap-3">
      {store.empleados.length === 0 && <div className="text-sm text-white/70">Sin empleados aún.</div>}
      {store.empleados.map(e=> (
        <div key={e.id} className="flex items-center gap-2 justify-between border border-[#112e39] rounded-xl p-2 bg-[#131d27]/40">
          <div className="flex-1">
            <div className="font-medium">{e.nombre} {e.activo? <span className="text-green-300 text-xs">(activo)</span> : <span className="text-white/60 text-xs">(inactivo)</span>}</div>
            <div className="text-xs text-white/70">Sueldo base: {ARS_MASK(e.sueldoBase, hideSalaries)} • Rol: <span className="uppercase">{e.rol}</span></div>
          </div>
          <div className="flex items-center gap-2">
            <input type="text" className="border rounded px-2 py-1 w-28 bg-[#130f16] border-[#112e39]" defaultValue={e.sueldoBase.toLocaleString('es-AR')} onBlur={ev=> setBase(e.id, ev.currentTarget.value)} placeholder="50.000" />
            <select className="border rounded px-2 py-1 bg-[#130f16] border-[#112e39]" value={e.rol} onChange={ev=>setRolUI(e.id, ev.target.value as Rol)}>
              <option value="vendedor">Vendedor</option>
              <option value="deposito">Depósito</option>
            </select>
            <button onClick={()=>toggleActivo(e.id)} className="text-xs border rounded px-2 py-1 border-[#112e39]">{e.activo? "Desactivar" : "Activar"}</button>
            <button onClick={()=>remove(e.id)} className="text-xs border rounded px-2 py-1 text-red-300 border-[#112e39]">Eliminar</button>
          </div>
        </div>
      ))}
    </div>
  );
}

function TxForm({ empleados, onAdd, goToTab }: { empleados: Employee[]; onAdd: (tx: Tx) => void; goToTab?: (t: 'semanal'|'prestamos'|'descuentos') => void; }) {
  const [empleadoId, setEmpleadoId] = useState<string>(empleados[0]?.id || "");
  const [tipo, setTipo] = useState<TxType>("anticipo");
  const [montoStr, setMontoStr] = useState<string>("");
  const [fechaISO, setFechaISO] = useState<string>(iso(new Date()));
  const [nota, setNota] = useState<string>("");

  // préstamo: cuotaMonto fijo
  const [cuotaMontoStr, setCuotaMontoStr] = useState<string>("");

  useEffect(()=> { if (empleados.length && !empleadoId) setEmpleadoId(empleados[0].id); }, [empleados]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const n = parseARSInput(montoStr);
    if (!empleadoId || !Number.isFinite(n)) return;
    const base: Tx = { id: uid(), empleadoId, tipo, monto: n, fechaISO, nota: nota.trim() || undefined };
    const tx: Tx = tipo === 'prestamo' ? { ...base, cuotaMonto: Math.max(0, parseARSInput(cuotaMontoStr)||0) } : base;
    onAdd(tx);
    setMontoStr("");
    setNota("");
    setCuotaMontoStr("");
    if (tipo==='prestamo' && goToTab) goToTab('prestamos');
  };

  return (
    <form onSubmit={submit} className="grid gap-2">
      <label className="text-sm">Empleado</label>
      <select className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" value={empleadoId} onChange={e=>setEmpleadoId(e.target.value)}>
        {empleados.map(e=> <option key={e.id} value={e.id}>{e.nombre}</option>)}
      </select>

      <label className="text-sm">Tipo</label>
      <div className="flex flex-wrap gap-3">
        <label className="flex items-center gap-2"><input type="radio" checked={tipo==='anticipo'} onChange={()=>setTipo('anticipo')} /> Anticipo</label>
        <label className="flex items-center gap-2"><input type="radio" checked={tipo==='consumo'} onChange={()=>setTipo('consumo')} /> Consumo</label>
        <label className="flex items-center gap-2"><input type="radio" checked={tipo==='prestamo'} onChange={()=>setTipo('prestamo')} /> Préstamo</label>
        <label className="flex items-center gap-2"><input type="radio" checked={tipo==='farmacia'} onChange={()=>setTipo('farmacia')} /> Farmacia</label>
      </div>

      <label className="text-sm">Monto (ARS)</label>
      <input value={montoStr} onChange={e=>setMontoStr(formatARSInput(e.target.value))} className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" placeholder="Ej: 50.000" />

      {tipo==='prestamo' && (
        <div className="grid grid-cols-1 gap-3">
          <div>
            <label className="text-sm">Monto de la cuota semanal (ARS)</label>
            <input value={cuotaMontoStr} onChange={e=>setCuotaMontoStr(formatARSInput(e.target.value))} className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" placeholder="Ej: 5.000" />
          </div>
        </div>
      )}

      <label className="text-sm">Fecha</label>
      <input type="date" value={fechaISO} onChange={e=>setFechaISO(e.target.value)} className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" />

      <label className="text-sm">Nota (opcional)</label>
      <input value={nota} onChange={e=>setNota(e.target.value)} className="border rounded px-3 py-2 bg-[#130f16] border-[#112e39]" placeholder="Ej: Equipo de seguridad / Compra farmacia" />

      <button className="mt-2 bg-[#0e5f5d] text-white rounded-lg py-2 hover:opacity-90">Guardar movimiento</button>
    </form>
  );
}

// Panel para gestionar la aplicación/omisión de cuotas en la semana seleccionada
function PrestamosSemanaPanel({ store, setStore, finDeSemanaISO }: { store: Store; setStore: React.Dispatch<React.SetStateAction<Store>>; finDeSemanaISO: string; }) {
  const prestamos = store.txs.filter(t=>t.tipo==='prestamo');
  const items = prestamos.map(p=>{
    const cuota = Math.max(0, Number(p.cuotaMonto||0));
    const omit = isOmitida(p.id, finDeSemanaISO, store.overrides);
    return { p, cuota, omit };
  }).filter(x=> x.cuota>0 || x.omit ); // mostrar si corresponde cuota o si está omitido

  const nombre = (id: EmpId) => store.empleados.find(e=>e.id===id)?.nombre || "—";

  const omitir = (prestamoId: string) => {
    const motivo = prompt("Motivo para NO aplicar el descuento esta semana (Lun→Sáb):");
    if (!motivo || !motivo.trim()) return;
    const o: SkipOverride = { id: uid(), prestamoId, semanaFinISO: finDeSemanaISO, motivo: motivo.trim(), fechaISO: iso(new Date()) };
    setStore(s=> ({ ...s, overrides: [...s.overrides, o] }));
  };
  const quitarOmitir = (prestamoId: string) => setStore(s=> ({ ...s, overrides: s.overrides.filter(o=> !(o.prestamoId===prestamoId && o.semanaFinISO===finDeSemanaISO)) }));

  if (items.length===0) return null;

  return (
    <div className="mt-4 border border-[#112e39] rounded-xl p-3 bg-[#131d27]/40">
      <div className="font-medium mb-2">Cuotas de préstamos — semana {finDeSemanaISO} (Lun→Sáb)</div>
      <div className="space-y-2">
        {items.map(({p, cuota, omit})=> (
          <div key={p.id} className="flex items-center justify-between text-sm">
            <div>
              <div className="font-medium">{nombre(p.empleadoId)}</div>
              <div className="text-white/80">Préstamo: {ARS(p.monto)} — Cuota semanal: {ARS(cuota)}</div>
              {omit ? <div className="text-xs text-orange-300">Omitido esta semana. Motivo: {omit.motivo} — ({omit.fechaISO})</div> : <div className="text-xs text-white/60">Se aplicará automáticamente en el neto.</div>}
            </div>
            <div className="flex gap-2">
              {!omit && cuota>0 && <button onClick={()=>omitir(p.id)} className="border border-[#112e39] rounded px-2 py-1">No aplicar</button>}
              {omit && <button onClick={()=>quitarOmitir(p.id)} className="border border-[#112e39] rounded px-2 py-1">Aplicar igual</button>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Resumen general de préstamos (pestaña independiente)
function PrestamosResumen({ store, finDeSemanaISO }: { store: Store; finDeSemanaISO: string; }) {
  const prestamos = store.txs.filter(t=>t.tipo==='prestamo');
  const nombre = (id: EmpId) => store.empleados.find(e=>e.id===id)?.nombre || "—";
  const rows = prestamos.map(p=> {
    const prog = loanProgress(p, store.overrides, finDeSemanaISO);
    return { p, ...prog, empleado: nombre(p.empleadoId) };
  }).sort((a,b)=> a.empleado.localeCompare(b.empleado));

  return (
    <div className="space-y-4">
      <div className="text-sm text-white/80">Semanas consideradas: <strong>Lunes a Sábado</strong>. Si una cuota no se descuenta, se muestra el <strong>motivo y fecha</strong>.</div>
      <div className="overflow-auto">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="bg-[#112e39]">
              <Th>Empleado</Th>
              <Th className="text-right">Monto préstamo</Th>
              <Th className="text-right">Cuota semanal</Th>
              <Th className="text-right">Semanas aplicadas</Th>
              <Th className="text-right">Pagado</Th>
              <Th className="text-right">Saldo</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r=> (
              <tr key={r.p.id} className="border-b border-[#112e39] align-top">
                <Td>{r.empleado}</Td>
                <TdRight>{ARS(r.p.monto)}</TdRight>
                <TdRight>{ARS(r.cuota)}</TdRight>
                <TdRight>{r.appliedWeeks}</TdRight>
                <TdRight>{ARS(r.paid)}</TdRight>
                <TdRight className={r.remaining>0?"text-purple-300":"text-green-300 font-semibold"}>{ARS(r.remaining)}</TdRight>
              </tr>
            ))}
            {rows.length===0 && <tr><Td colSpan={6} className="text-center py-6 text-white/60">No hay préstamos cargados.</Td></tr>}
          </tbody>
        </table>
      </div>

      {rows.map(r=>{
        const omits = store.overrides.filter(o=>o.prestamoId===r.p.id).sort((a,b)=> a.semanaFinISO.localeCompare(b.semanaFinISO));
        if (!omits.length) return null;
        return (
          <div key={r.p.id} className="text-xs border border-[#112e39] rounded-xl p-3 bg-[#131d27]/40">
            <div className="font-medium mb-1">Omisiones de {r.empleado}</div>
            <ul className="list-disc ml-5">
              {omits.map(o=> <li key={o.id}>Semana {o.semanaFinISO} — Motivo: {o.motivo} — Registrado: {o.fechaISO}</li>)}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

function TxHistory({ store, setStore }: { store: Store; setStore: React.Dispatch<React.SetStateAction<Store>> }) {
  const limiteISO = (()=> { const d=new Date(); d.setDate(d.getDate()-30); return iso(d); })();
  const recientes = store.txs
    .filter(t=>t.fechaISO>=limiteISO)
    .sort((a,b)=> a.fechaISO===b.fechaISO? 0 : (a.fechaISO<b.fechaISO? 1:-1));

  const nombre = (id: EmpId) => store.empleados.find(e=>e.id===id)?.nombre || "—";

  const borrar = (id: string) => setStore(s=>({ ...s, txs: s.txs.filter(t=>t.id!==id), overrides: s.overrides.filter(o=>o.prestamoId!==id) }));

  const imprimirComprobante = (t: Tx) => {
    const emp = nombre(t.empleadoId);
    abrirComprobante({
      tipo: t.tipo,
      numero: `C-${t.fechaISO.replaceAll('-','')}-${t.id.slice(0,5)}`,
      fecha: t.fechaISO,
      empleado: emp,
      monto: t.monto,
      nota: t.nota,
      cuotaMonto: t.cuotaMonto
    });
  };

  const tipoClase = (tipo: TxType) => {
    if (tipo==='anticipo') return "text-orange-300";
    if (tipo==='prestamo') return "text-purple-300";
    if (tipo==='farmacia') return "text-teal-300";
    return "text-red-300"; // consumo
  };

  return (
    <div className="overflow-auto">
      <table className="min-w-full text-sm">
        <thead>
          <tr className="bg-[#112e39]">
            <Th>Fecha</Th>
            <Th>Empleado</Th>
            <Th>Tipo</Th>
            <Th className="text-right">Monto</Th>
            <Th>Nota</Th>
            <Th></Th>
          </tr>
        </thead>
        <tbody>
          {recientes.map(t=> (
            <tr key={t.id} className="border-b border-[#112e39]">
              <Td>{t.fechaISO}</Td>
              <Td>{nombre(t.empleadoId)}</Td>
              <Td className={tipoClase(t.tipo)}>{t.tipo}</Td>
              <TdRight>{ARS(t.monto)}</TdRight>
              <Td>{t.nota||""}</Td>
              <Td className="text-right">
                {(t.tipo==='anticipo' || t.tipo==='prestamo') && (
                  <button onClick={()=>imprimirComprobante(t)} className="text-xs border border-[#112e39] rounded px-2 py-1 mr-2">Comprobante</button>
                )}
                <button onClick={()=>borrar(t.id)} className="text-xs border border-[#112e39] rounded px-2 py-1 text-red-300">Borrar</button>
              </Td>
            </tr>
          ))}
          {recientes.length===0 && <tr><Td colSpan={6} className="text-center py-6 text-white/60">Sin movimientos en los últimos 30 días.</Td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function ExportButtons({ store, resumen, semanaDesdeISO, finDeSemanaISO }: { store: Store; resumen: SummaryRow[]; semanaDesdeISO: string; finDeSemanaISO: string; }) {
  // Ordenamos por rol y nombre para exportaciones
  const empleadosById = new Map(store.empleados.map(e=>[e.id, e]));
  const rowsOrdered = [...resumen].sort((a,b)=>{
    const ra = empleadosById.get(a.empleadoId)?.rol || 'vendedor';
    const rb = empleadosById.get(b.empleadoId)?.rol || 'vendedor';
    if (ra !== rb) return ra.localeCompare(rb);
    return a.nombre.localeCompare(b.nombre);
  });

  const totals = rowsOrdered.reduce((acc,r)=>({
    base: acc.base + r.base,
    anticipos: acc.anticipos + r.anticipos,
    consumos: acc.consumos + r.consumos,
    farmacia: acc.farmacia + r.farmacia,
    prestamos: acc.prestamos + r.prestamos,
    neto: acc.neto + r.neto,
  }), {base:0,anticipos:0,consumos:0,farmacia:0,prestamos:0,neto:0});

  const exportCSV = () => {
    const header = ["Empleado","Rol","Sueldo base","Anticipos","Consumos","Farmacia","Préstamos (cuotas)","Neto","Semana desde","Semana hasta","Generado"];
    const body = rowsOrdered.map(r=>{
      const rol = empleadosById.get(r.empleadoId)?.rol || '';
      return [r.nombre, rol, r.base, r.anticipos, r.consumos, r.farmacia, r.prestamos, r.neto, semanaDesdeISO, finDeSemanaISO, iso(new Date())];
    });
    const tot = ["TOTAL","", totals.base, totals.anticipos, totals.consumos, totals.farmacia, totals.prestamos, totals.neto, "","",""];
    const rows = [header, ...body, tot];
    const csv = rows.map(r=> r.map(x=> String(x).replace(/\./g, ',')).join(';')).join("\n");
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'reporte-sueldos_' + finDeSemanaISO + '.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportPDF = () => {
    const w = window.open('', '_blank', 'width=900,height=1000');
    if (!w) return;
    const rowsHtml = rowsOrdered.map(r=>{
      const rol = empleadosById.get(r.empleadoId)?.rol || '';
      return '<tr>'+
        '<td>'+r.nombre+'</td>'+
        '<td class="c">'+rol+'</td>'+
        '<td class="r">'+ARS(r.base)+'</td>'+
        '<td class="r">'+ARS(r.anticipos)+'</td>'+
        '<td class="r">'+ARS(r.consumos)+'</td>'+
        '<td class="r">'+ARS(r.farmacia)+'</td>'+
        '<td class="r">'+ARS(r.prestamos)+'</td>'+
        '<td class="r b">'+ARS(r.neto)+'</td>'+
      '</tr>';
    }).join('');
    const html = '<!doctype html><html lang="es"><head><meta charset="utf-8"/>'+
      '<title>Resumen semanal '+finDeSemanaISO+'</title>'+
      '<style>'+`
        body { font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial; margin: 24px; }
        h1 { margin: 0 0 8px; font-size: 20px; }
        .muted { color:#555; font-size:12px; margin-bottom:12px; }
        table { width:100%; border-collapse:collapse; }
        th, td { padding:8px; border-bottom:1px solid #ddd; }
        th { background:#f3f4f6; text-align:left; }
        .r { text-align:right; }
        .c { text-align:center; }
        .b { font-weight:600; }
        tfoot td { font-weight:600; background:#fafafa; }
      `+'</style></head><body>'+
      '<h1>Resumen semanal (Lun→Sáb)</h1>'+
      '<div class="muted">Semana: '+semanaDesdeISO+' a '+finDeSemanaISO+' — Generado: '+iso(new Date())+'</div>'+
      '<table>'+
        '<thead><tr><th>Empleado</th><th class="c">Rol</th><th class="r">Sueldo base</th><th class="r">Anticipos</th><th class="r">Consumos</th><th class="r">Farmacia</th><th class="r">Préstamos</th><th class="r">Neto</th></tr></thead>'+
        '<tbody>'+(rowsHtml || '<tr><td colspan="8" class="c">Sin datos</td></tr>')+'</tbody>'+
        '<tfoot><tr><td colspan="2">Totales</td><td class="r">'+ARS(totals.base)+'</td><td class="r">'+ARS(totals.anticipos)+'</td><td class="r">'+ARS(totals.consumos)+'</td><td class="r">'+ARS(totals.farmacia)+'</td><td class="r">'+ARS(totals.prestamos)+'</td><td class="r">'+ARS(totals.neto)+'</td></tr></tfoot>'+
      '</table>'+
      '<script>setTimeout(()=>window.print(), 200);<\/script>'+
    '</body></html>';
    w.document.write(html); w.document.close();
  };

  return (
    <div className="flex gap-2">
      <button onClick={exportCSV} className="border border-[#112e39] rounded px-3 py-2 text-sm">Exportar CSV</button>
      <button onClick={exportPDF} className="border border-[#112e39] rounded px-3 py-2 text-sm">Exportar PDF</button>
    </div>
  );
}

// ==========================
// Descuentos Vendedores (pestaña)
// ==========================
function DescuentosVendedores({ store, resumen, semanaDesdeISO, finDeSemanaISO }: { store: Store; resumen: SummaryRow[]; semanaDesdeISO: string; finDeSemanaISO: string; }) {
  const vendedoresIds = new Set(store.empleados.filter(e=>e.rol==='vendedor' && e.activo).map(e=>e.id));
  const rows = resumen
    .filter(r => vendedoresIds.has(r.empleadoId))
    .map(r => ({
      empleado: r.nombre,
      anticipos: r.anticipos,
      consumos: r.consumos,
      farmacia: r.farmacia,
      prestamos: r.prestamos,
      total: r.anticipos + r.consumos + r.farmacia + r.prestamos,
    }));

  const totales = rows.reduce((acc, x)=>({
    anticipos: acc.anticipos + x.anticipos,
    consumos: acc.consumos + x.consumos,
    farmacia: acc.farmacia + x.farmacia,
    prestamos: acc.prestamos + x.prestamos,
    total: acc.total + x.total,
  }), {anticipos:0,consumos:0,farmacia:0,prestamos:0,total:0});

  const exportCSV = () => {
    const csvRows = [
      ["Empleado","Anticipos","Consumos","Farmacia","Préstamos","Total descuentos","Semana (Lun→Sáb)"],
      ...rows.map(x=> [x.empleado, x.anticipos, x.consumos, x.farmacia, x.prestamos, x.total, `${semanaDesdeISO} a ${finDeSemanaISO}`])
    ];
    const csv = csvRows.map(r=>r.join(";")).join("\n");
    const blob = new Blob(["\uFEFF"+csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = `descuentos-vendedores_${finDeSemanaISO}.csv`; a.click(); URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-end justify-between">
        <div className="text-sm text-white/80">Semana (Lun→Sáb): <strong>{semanaDesdeISO} → {finDeSemanaISO}</strong></div>
        <div className="flex gap-2">
          <button onClick={exportCSV} className="border border-[#112e39] rounded px-3 py-2 text-sm">Exportar CSV</button>
          <button onClick={()=>window.print()} className="border border-[#112e39] rounded px-3 py-2 text-sm">Imprimir</button>
        </div>
      </div>

      <div className="overflow-auto">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="bg-[#112e39]">
              <Th>Empleado</Th>
              <Th className="text-right">Anticipos</Th>
              <Th className="text-right">Consumos</Th>
              <Th className="text-right">Farmacia</Th>
              <Th className="text-right">Préstamos</Th>
              <Th className="text-right">Total descuentos</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map(x=> (
              <tr key={x.empleado} className="border-b border-[#112e39]">
                <Td>{x.empleado}</Td>
                <TdRight className={x.anticipos?"text-orange-300":undefined}>{ARS(x.anticipos)}</TdRight>
                <TdRight className={x.consumos?"text-red-300":undefined}>{ARS(x.consumos)}</TdRight>
                <TdRight className={x.farmacia?"text-teal-300":undefined}>{ARS(x.farmacia)}</TdRight>
                <TdRight className={x.prestamos?"text-purple-300":undefined}>{ARS(x.prestamos)}</TdRight>
                <TdRight className="font-semibold">{ARS(x.total)}</TdRight>
              </tr>
            ))}
            {rows.length===0 && <tr><Td colSpan={6} className="text-center py-6 text-white/60">No hay descuentos en la semana seleccionada.</Td></tr>}
          </tbody>
          <tfoot>
            <tr className="bg-[#112e39]">
              <Td className="font-semibold">Totales</Td>
              <TdRight className="font-semibold">{ARS(totales.anticipos)}</TdRight>
              <TdRight className="font-semibold">{ARS(totales.consumos)}</TdRight>
              <TdRight className="font-semibold">{ARS(totales.farmacia)}</TdRight>
              <TdRight className="font-semibold">{ARS(totales.prestamos)}</TdRight>
              <TdRight className="font-semibold">{ARS(totales.total)}</TdRight>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

// ==========================
// Comprobante (ventana imprimible)
// ==========================
function abrirComprobante({ tipo, numero, fecha, empleado, monto, nota, cuotaMonto }:{ tipo: TxType; numero: string; fecha: string; empleado: string; monto: number; nota?: string; cuotaMonto?: number; }) {
  const titulo = tipo === 'prestamo' ? 'Comprobante de Préstamo' : 'Comprobante de Anticipo';
  const w = window.open('', '_blank', 'width=720,height=900');
  if (!w) return;
  const notaRow = nota ? `<tr><td><strong>Nota</strong></td><td class="right">${nota}</td></tr>` : '';
  const extra = (tipo==='prestamo' && cuotaMonto!=null) ? `<tr><td><strong>Cuota semanal</strong></td><td class="right">${(cuotaMonto).toLocaleString('es-AR',{style:'currency',currency:'ARS'})}</td></tr>` : '';
  const html = `<!DOCTYPE html>
  <html lang="es">
  <head>
    <meta charset="utf-8" />
    <title>${titulo} ${numero}</title>
    <style>
      body { font-family: system-ui, -apple-system, Segoe UI, Roboto, Ubuntu, Cantarell, 'Helvetica Neue', Arial; margin: 24px; }
      .box { border: 1px solid #000; padding: 16px; border-radius: 12px; }
      h1 { font-size: 20px; margin: 0 0 12px; }
      table { width: 100%; border-collapse: collapse; margin-top: 8px; }
      td { padding: 8px; border-bottom: 1px solid #ddd; }
      .right { text-align: right; }
      .muted { color: #555; font-size: 12px; }
      .sign { height: 60px; border-bottom: 1px solid #000; margin-top: 40px; }
      .flex { display: flex; gap: 24px; }
      .col { flex: 1; }
    </style>
  </head>
  <body>
    <div class="box">
      <h1>${titulo}</h1>
      <div class="muted">Nº ${numero}</div>
      <table>
        <tr><td><strong>Fecha</strong></td><td class="right">${fecha}</td></tr>
        <tr><td><strong>Empleado</strong></td><td class="right">${empleado}</td></tr>
        <tr><td><strong>Monto</strong></td><td class="right">${(monto).toLocaleString('es-AR',{style:'currency',currency:'ARS'})}</td></tr>
        <tr><td><strong>Tipo</strong></td><td class="right">${tipo.toUpperCase()}</td></tr>
        ${extra}
        ${notaRow}
      </table>
      <div class="flex">
        <div class="col">
          <div class="sign"></div>
          <div class="muted">Autorización (Caja)</div>
        </div>
        <div class="col">
          <div class="sign"></div>
          <div class="muted">Entregado por</div>
        </div>
      </div>
      <p class="muted">Este comprobante debe presentarse en Caja para autorizar la salida de fondos.</p>
    </div>
    <script>setTimeout(()=>window.print(), 200);</script>
  </body>
  </html>`;
  w.document.write(html);
  w.document.close();
}

// ==========================
// Cuenta (login/logout)
// ==========================
function AccountBox({ session, loading }: { session: Session | null; loading: boolean }) {
  const [email, setEmail] = useState("");
  const signIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    const { error } = await supabase.auth.signInWithOtp({ email: email.trim(), options: { emailRedirectTo: window.location.origin } });
    if (error) alert('Error: ' + error.message); else alert('Te envié un link a ' + email);
  };
  const signOut = async () => { await supabase.auth.signOut(); };
  if (loading) return <span className="opacity-70 text-xs">Sincronizando…</span>;
  if (session) return (
    <div className="flex items-center gap-2 text-xs">
      <span className="opacity-70">Conectado:</span>
      <span className="font-medium">{session.user.email ?? session.user.id}</span>
      <button onClick={signOut} className="border border-[#112e39] rounded px-2 py-1">Salir</button>
    </div>
  );
  return (
    <form onSubmit={signIn} className="flex items-center gap-2 text-xs">
      <input type="email" value={email} onChange={(e)=>setEmail(e.target.value)} placeholder="tu@email.com" className="border rounded px-2 py-1 bg-[#130f16] border-[#112e39]" />
      <button className="border border-[#112e39] rounded px-2 py-1">Entrar</button>
    </form>
  );
}

// ==========================
// Pruebas simples (consola)
// ==========================
function runSelfTests() {
  try {
    console.group("[App Sueldos] Self-tests");
    const empA: Employee = { id: "A", nombre: "Ana", sueldoBase: 100000, activo: true, rol: "vendedor" };
    const empB: Employee = { id: "B", nombre: "Beto", sueldoBase: 120000, activo: true, rol: "deposito" };
    const prestamoAna: Tx = { id: "p1", empleadoId: "A", tipo: "prestamo", monto: 200000, cuotaMonto: 5000, fechaISO: "2025-09-29" }; // lunes
    const mockBase: Store = { empleados: [empA, empB], txs: [
      { id: "t1", empleadoId: "A", tipo: "anticipo", monto: 10000, fechaISO: "2025-09-30" }, // mar
      { id: "t2", empleadoId: "A", tipo: "consumo",  monto:  5000, fechaISO: "2025-10-01" }, // mié
      { id: "t3", empleadoId: "A", tipo: "farmacia", monto:  2500, fechaISO: "2025-10-02" }, // jue
      prestamoAna,
      { id: "t4", empleadoId: "B", tipo: "consumo",  monto:  8000, fechaISO: "2025-10-01" }
    ], overrides: [] };

    // Semana que cierra Sábado 2025-10-04 (Lun 29 → Sáb 04)
    const hasta = "2025-10-04"; // sábado
    const desde = "2025-09-29"; // lunes
    const out = computeResumen(mockBase, desde, hasta);
    const ana = out.find(r=>r.empleadoId==="A");
    // Neto Ana: 100000 - anticipo(10000) - consumo(5000) - farmacia(2500) - prestamo(cuota 5000) = 77500
    console.assert(ana?.prestamos === 5000, `Cuota esperada 5000, actual ${ana?.prestamos}`);
    console.assert(ana?.farmacia === 2500, `Farmacia esperada 2500, actual ${ana?.farmacia}`);
    console.assert(ana?.neto === 77500, `Neto Ana esperado 77500, actual ${ana?.neto}`);

    // Progreso préstamo al 2025-10-04: 1 semana aplicada
    const prog1 = loanProgress(prestamoAna, [], hasta);
    console.assert(prog1.appliedWeeks === 1, `AppliedWeeks esperado 1, actual ${prog1.appliedWeeks}`);

    // Omitir cuota esta semana
    const mockOmit: Store = { ...mockBase, overrides: [{ id: "o1", prestamoId: "p1", semanaFinISO: hasta, motivo: "Falta de caja", fechaISO: "2025-10-04" }] };
    const out2 = computeResumen(mockOmit, desde, hasta);
    const ana2 = out2.find(r=>r.empleadoId==="A");
    console.assert(ana2?.prestamos === 0, `Con omisión, cuota esperada 0, actual ${ana2?.prestamos}`);

    const prog2 = loanProgress(prestamoAna, mockOmit.overrides, hasta);
    console.assert(prog2.appliedWeeks === 0, `AppliedWeeks con omisión esperado 0, actual ${prog2.appliedWeeks}`);

    // === Casos adicionales ===
    // 1) Avanzar 2 semanas más, con una omisión en el medio
    const hasta3 = "2025-10-18"; // sáb siguiente-siguiente
    const overrides3: SkipOverride[] = [
      { id: "o2", prestamoId: "p1", semanaFinISO: "2025-10-11", motivo: "Caja prioriza otro pago", fechaISO: "2025-10-11" }
    ];
    const prog3 = loanProgress(prestamoAna, overrides3, hasta3);
    console.assert(prog3.totalWeeks === 3, `TotalWeeks esperado 3, actual ${prog3.totalWeeks}`);
    console.assert(prog3.appliedWeeks === 2, `AppliedWeeks esperado 2, actual ${prog3.appliedWeeks}`);
    console.assert(prog3.paid === 10000, `Paid esperado 10000, actual ${prog3.paid}`);

    // 2) Chequear que movimientos fuera de la semana no afecten
    const out4 = computeResumen({ ...mockBase, txs: [...mockBase.txs, { id: "tX", empleadoId: "A", tipo: "consumo", monto: 9999, fechaISO: "2025-10-10" }] }, desde, hasta);
    const ana4 = out4.find(r=>r.empleadoId==="A");
    console.assert(ana4?.consumos === 5000, `Consumo debe seguir 5000 dentro semana: actual ${ana4?.consumos}`);

    // 3) parseARSInput + formatARSInput
    console.assert(parseARSInput("50.000") === 50000, `parseARSInput('50.000') debe ser 50000 y es ${parseARSInput("50.000")}`);
    console.assert(formatARSInput("50000") === "50.000", `formatARSInput('50000') debe ser '50.000' y es ${formatARSInput("50000")}`);
    console.assert(parseARSInput("1.234,56") === 1234.56, `parseARSInput('1.234,56') debe ser 1234.56 y es ${parseARSInput("1.234,56")}`);

    console.log("✔️ Self-tests OK");
  } catch (err) {
    console.error("❌ Self-tests error", err);
  } finally {
    console.groupEnd();
  }
}
