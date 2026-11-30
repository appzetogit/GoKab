import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Gem, Loader2, UserPlus, Search, X, Check } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../../../shared/api/axiosInstance';

const unwrap = (res) => res?.data ?? res ?? {};
const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;
const DAY = 24 * 60 * 60 * 1000;

const EliteDrivers = () => {
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState('');

  // --- Upgrade an existing (already-registered) driver to a paid plan ---
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState([]);
  const [picked, setPicked] = useState(null);
  const [plan, setPlan] = useState('prime'); // prime = Elite, middle = Pro
  const [days, setDays] = useState('30');
  const [saving, setSaving] = useState(false);

  const resetUpgrade = () => {
    setUpgradeOpen(false);
    setSearch('');
    setResults([]);
    setPicked(null);
    setPlan('prime');
    setDays('30');
  };

  const runSearch = async (e) => {
    e?.preventDefault?.();
    const q = search.trim();
    if (q.length < 2) return toast.error('Type at least 2 characters (name or phone)');
    try {
      setSearching(true);
      const res = await api.get('/admin/drivers', { params: { search: q, limit: 10 } });
      setResults(unwrap(res).results || []);
    } catch (err) {
      toast.error(errorText(err, 'Search failed'));
    } finally {
      setSearching(false);
    }
  };

  const submitUpgrade = async () => {
    if (!picked) return toast.error('Pick a driver first');
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 3650) return toast.error('Enter a whole number of days (1 to 3650)');
    try {
      setSaving(true);
      await api.patch(`/admin/driver-network/drivers/${picked._id}/category`, {
        category: plan,
        valid_until: new Date(Date.now() + n * DAY).toISOString(),
      });
      toast.success(`${picked.name || 'Driver'} upgraded to ${plan === 'prime' ? 'Elite' : 'Pro'}`);
      resetUpgrade();
      await load();
    } catch (err) {
      toast.error(errorText(err, 'Upgrade failed'));
    } finally {
      setSaving(false);
    }
  };

  const load = useCallback(async () => {
    try {
      const res = await api.get('/admin/driver-network/elite-drivers');
      setRows(unwrap(res).results || []);
    } catch (err) {
      toast.error(errorText(err, 'Failed to load Elite drivers'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const extend = async (row) => {
    const answer = window.prompt(`Add how many days to ${row.name}'s Elite plan?`, '30');
    if (answer === null) return;
    const days = Number(answer);
    if (!Number.isInteger(days) || days < 1 || days > 3650) return toast.error('Enter a whole number of days (1 to 3650)');
    const base = row.valid_until && new Date(row.valid_until).getTime() > Date.now() ? new Date(row.valid_until).getTime() : Date.now();
    try {
      setBusy(row.id);
      await api.patch(`/admin/driver-network/drivers/${row.id}/category`, {
        category: 'prime',
        valid_until: new Date(base + days * DAY).toISOString(),
      });
      toast.success('Plan extended');
      await load();
    } catch (err) {
      toast.error(errorText(err, 'Failed to extend'));
    } finally {
      setBusy('');
    }
  };

  const remove = async (row) => {
    if (!window.confirm(`Take Elite from ${row.name}? They go back to the Basic plan and the slot is freed.`)) return;
    try {
      setBusy(row.id);
      await api.patch(`/admin/driver-network/drivers/${row.id}/category`, { category: 'lower', reason: 'admin_removed_elite' });
      toast.success('Elite removed');
      await load();
    } catch (err) {
      toast.error(errorText(err, 'Failed to remove'));
    } finally {
      setBusy('');
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <Loader2 className="w-10 h-10 text-indigo-600 animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F1F5F9]">
      <div className="max-w-[1200px] mx-auto p-4 md:p-8 space-y-8 pb-32">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3">
            <Gem className="text-indigo-600" />
            <div>
              <h1 className="text-xl font-black text-slate-900">Elite Drivers ({rows.length})</h1>
              <p className="text-xs text-slate-500">Everyone who has the Elite plan now, and when it ends.</p>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => setUpgradeOpen(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-indigo-200 bg-white px-5 py-3 text-sm font-bold text-indigo-600 hover:bg-indigo-50"
            >
              <Gem size={16} /> Upgrade existing driver
            </button>
            <Link
              to="/admin/elite/create"
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-3 text-sm font-bold text-white hover:bg-indigo-700"
            >
              <UserPlus size={16} /> Add driver
            </Link>
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
          {rows.length === 0 ? (
            <p className="p-10 text-center text-sm text-slate-400">No Elite drivers yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-6 py-3">Driver</th>
                    <th className="px-6 py-3">City</th>
                    <th className="px-6 py-3">Slot</th>
                    <th className="px-6 py-3">Valid until</th>
                    <th className="px-6 py-3" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} className="border-t border-slate-100">
                      <td className="px-6 py-3">
                        <div className="font-bold text-slate-800">{row.name}</div>
                        <div className="text-xs text-slate-400">{row.phone}</div>
                      </td>
                      <td className="px-6 py-3">{row.city || '-'}</td>
                      <td className="px-6 py-3">{row.slot_no ? `#${row.slot_no}` : '-'}</td>
                      <td className="px-6 py-3">
                        {row.valid_until ? new Date(row.valid_until).toLocaleDateString() : '-'}
                        {row.days_left !== null && (
                          <span className={`ml-2 text-[11px] font-bold ${row.days_left <= 5 ? 'text-rose-600' : 'text-slate-400'}`}>
                            {row.days_left} day{row.days_left === 1 ? '' : 's'} left
                          </span>
                        )}
                      </td>
                      <td className="px-6 py-3 text-right whitespace-nowrap">
                        <button
                          onClick={() => extend(row)}
                          disabled={busy === row.id}
                          className="mr-2 rounded-lg border border-indigo-200 px-3 py-2 text-xs font-bold text-indigo-600 hover:bg-indigo-50 disabled:opacity-50"
                        >
                          Extend
                        </button>
                        <button
                          onClick={() => remove(row)}
                          disabled={busy === row.id}
                          className="rounded-lg border border-rose-200 px-3 py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 disabled:opacity-50"
                        >
                          Remove Elite
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {upgradeOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={resetUpgrade}>
          <div
            className="w-full max-w-lg rounded-2xl bg-white shadow-xl max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
              <div className="flex items-center gap-2">
                <Gem className="text-indigo-600" size={18} />
                <h2 className="text-base font-black text-slate-900">Upgrade a driver</h2>
              </div>
              <button onClick={resetUpgrade} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100">
                <X size={18} />
              </button>
            </div>

            <div className="space-y-5 p-5">
              {/* 1. Find the driver */}
              <div>
                <label className="mb-1.5 block text-xs font-bold text-slate-600">Find driver (name or phone)</label>
                <form onSubmit={runSearch} className="flex gap-2">
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="e.g. Ramesh or 98765..."
                    className="flex-1 rounded-xl border border-slate-200 px-4 py-2.5 text-sm outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
                  />
                  <button
                    type="submit"
                    disabled={searching}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {searching ? <Loader2 className="animate-spin" size={16} /> : <Search size={16} />}
                    Search
                  </button>
                </form>

                {results.length > 0 && (
                  <div className="mt-2 max-h-48 overflow-y-auto rounded-xl border border-slate-100">
                    {results.map((d) => (
                      <button
                        key={d._id}
                        onClick={() => setPicked(d)}
                        className={`flex w-full items-center justify-between px-4 py-2.5 text-left text-sm hover:bg-slate-50 ${
                          picked?._id === d._id ? 'bg-indigo-50' : ''
                        }`}
                      >
                        <span>
                          <span className="font-bold text-slate-800">{d.name || 'Unknown'}</span>
                          <span className="ml-2 text-xs text-slate-400">{d.phone || d.mobile || '-'}</span>
                        </span>
                        {picked?._id === d._id && <Check size={16} className="text-indigo-600" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* 2. Plan + days (only once a driver is picked) */}
              {picked && (
                <>
                  <div className="rounded-xl bg-slate-50 px-4 py-3 text-sm">
                    Upgrading <span className="font-bold text-slate-900">{picked.name || 'Unknown'}</span>
                    <span className="text-slate-400"> · {picked.phone || picked.mobile || '-'}</span>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-xs font-bold text-slate-600">Plan</label>
                    <div className="grid grid-cols-2 gap-2">
                      {[
                        { key: 'prime', label: 'Elite', note: 'Needs a free city slot' },
                        { key: 'middle', label: 'Pro', note: 'No slot needed' },
                      ].map((p) => (
                        <button
                          key={p.key}
                          onClick={() => setPlan(p.key)}
                          className={`rounded-xl border px-4 py-3 text-left ${
                            plan === p.key ? 'border-indigo-500 bg-indigo-50' : 'border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          <div className="text-sm font-bold text-slate-900">{p.label}</div>
                          <div className="text-[11px] text-slate-400">{p.note}</div>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-xs font-bold text-slate-600">Valid for (days)</label>
                    <input
                      type="number"
                      min="1"
                      max="3650"
                      value={days}
                      onChange={(e) => setDays(e.target.value)}
                      className="w-32 rounded-xl border border-slate-200 px-4 py-2.5 text-sm outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
                    />
                  </div>

                  <p className="text-[11px] text-slate-400">
                    Elite/Pro need a commercial vehicle. Any existing paid plan is replaced.
                  </p>
                </>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-4">
              <button onClick={resetUpgrade} className="rounded-xl px-4 py-2.5 text-sm font-bold text-slate-600 hover:bg-slate-100">
                Cancel
              </button>
              <button
                onClick={submitUpgrade}
                disabled={!picked || saving}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {saving && <Loader2 className="animate-spin" size={16} />}
                Upgrade to {plan === 'prime' ? 'Elite' : 'Pro'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default EliteDrivers;
