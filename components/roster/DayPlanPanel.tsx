"use client";

import { CalendarClock, Plus, X } from "lucide-react";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { DayPlan, PlannedTask } from "@/lib/dayPlanTypes";
import type { Person } from "@/lib/people";
import type { RosterEmployee } from "@/lib/rosterTypes";
import { formatShortTime } from "@/lib/rosterTimeline";
import { createId } from "@/lib/rosterTypes";
import type { TaskTemplate } from "@/lib/taskTemplates";

function addMinutes(time: string, minutes: number) {
  const [h, m] = time.split(":").map(Number);
  const total = Math.min(23 * 60 + 45, h * 60 + m + minutes);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * The day's notes and the tasks set for particular people (a meeting, study
 * time), which can be entered before the roster is made. Planned tasks go on
 * the roster as locked blocks, so Autofill works around them.
 */
export default function DayPlanPanel({
  plan,
  people,
  employees,
  templates,
  onChange,
}: {
  plan: DayPlan | null;
  people: Person[];
  employees: RosterEmployee[];
  templates: TaskTemplate[];
  onChange: (plan: DayPlan) => void;
}) {
  const [notes, setNotes] = useState(plan?.notes ?? "");
  const notesTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [personId, setPersonId] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [label, setLabel] = useState("");
  const [start, setStart] = useState("10:00");
  const [end, setEnd] = useState("11:00");

  useEffect(() => {
    setNotes(plan?.notes ?? "");
  }, [plan?.date, plan?.notes]);
  useEffect(() => () => {
    if (notesTimer.current) clearTimeout(notesTimer.current);
  }, []);

  const onRoster = useMemo(() => new Set(employees.map((emp) => String(emp.id))), [employees]);
  const sortedPeople = useMemo(
    () =>
      [...people].sort(
        (a, b) => Number(onRoster.has(String(b.id))) - Number(onRoster.has(String(a.id))) || a.name.localeCompare(b.name)
      ),
    [people, onRoster]
  );
  const taskOptions = useMemo(
    () => templates.filter((template) => template.id && template.name).sort((a, b) => a.name.localeCompare(b.name)),
    [templates]
  );
  const nameOf = (id: string) => people.find((person) => String(person.id) === id)?.name ?? "Someone";
  const templateName = (id: string) => templates.find((template) => template.id === id)?.name ?? "";

  if (!plan) return null;

  const saveNotes = (value: string, delay: number) => {
    if (notesTimer.current) clearTimeout(notesTimer.current);
    notesTimer.current = setTimeout(() => {
      if (value !== plan.notes) onChange({ ...plan, notes: value });
    }, delay);
  };

  const items = [...plan.items].sort((a, b) => a.start.localeCompare(b.start) || nameOf(a.personId).localeCompare(nameOf(b.personId)));
  const canAdd = !!personId && start < end && (!!templateId || !!label.trim());

  const addItem = () => {
    if (!canAdd) return;
    const item: PlannedTask = { id: createId(), personId, templateId, label: label.trim(), start, end };
    onChange({ ...plan, notes, items: [...plan.items, item] });
    setLabel("");
  };

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2 className="card-title">Notes and planned tasks</h2>
          <p className="card-description">
            Notes print at the bottom of the exported roster. Planned tasks go on the roster, locked, and Autofill works
            around them. You can add these before the day.
          </p>
        </div>
      </div>
      <div className="grid gap-5 px-5 py-4 lg:grid-cols-2">
        <div>
          <label htmlFor="day-notes" className="field-label">
            Notes for the day
          </label>
          <textarea
            id="day-notes"
            className="input h-auto min-h-[112px] w-full py-2 leading-5"
            value={notes}
            maxLength={4000}
            placeholder="e.g. School group at 10am, coffee cart from 2pm"
            onChange={(event) => {
              setNotes(event.target.value);
              saveNotes(event.target.value, 1000);
            }}
            onBlur={() => saveNotes(notes, 0)}
          />
        </div>
        <div>
          <p className="field-label">Planned tasks</p>
          {items.length ? (
            <ul className="mb-3 divide-y divide-[var(--border)] rounded-[var(--radius-md)] border border-[var(--border)]">
              {items.map((item) => (
                <li key={item.id} className="flex items-center gap-3 px-3 py-2 text-[13.5px]">
                  <CalendarClock className="h-4 w-4 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{nameOf(item.personId)}</span>
                    {": "}
                    {item.label || templateName(item.templateId) || "Task"}
                    <span className="text-[var(--text-muted)]">
                      {" "}
                      {formatShortTime(item.start)}-{formatShortTime(item.end)}
                    </span>
                    {!onRoster.has(item.personId) && (
                      <span className="badge badge-warning ml-2">Not on this roster</span>
                    )}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm btn-icon"
                    aria-label={`Remove ${nameOf(item.personId)}'s ${item.label || templateName(item.templateId) || "task"}`}
                    onClick={() => onChange({ ...plan, notes, items: plan.items.filter((entry) => entry.id !== item.id) })}
                  >
                    <X />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mb-3 text-[13px] text-[var(--text-muted)]">None yet.</p>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <select className="input h-8 text-[13px]" aria-label="Person" value={personId} onChange={(event) => setPersonId(event.target.value)}>
              <option value="">Person…</option>
              {sortedPeople.map((person) => (
                <option key={person.id} value={String(person.id)}>
                  {person.name}
                </option>
              ))}
            </select>
            <select
              className="input h-8 text-[13px]"
              aria-label="Task"
              value={templateId}
              onChange={(event) => setTemplateId(event.target.value)}
            >
              <option value="">Other…</option>
              {taskOptions.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}
                </option>
              ))}
            </select>
            <input
              className="input h-8 w-[150px] text-[13px]"
              aria-label="Label on the roster"
              placeholder={templateId ? templateName(templateId) : "e.g. Meeting"}
              value={label}
              maxLength={120}
              onChange={(event) => setLabel(event.target.value)}
            />
            <input
              type="time"
              className="input time-input-no-icon h-8 w-[92px] px-2 text-[13px] tabular-nums"
              aria-label="Starts"
              step={900}
              value={start}
              onChange={(event) => {
                const next = event.target.value;
                if (next && end <= next) setEnd(addMinutes(next, 60));
                setStart(next);
              }}
            />
            <input
              type="time"
              className="input time-input-no-icon h-8 w-[92px] px-2 text-[13px] tabular-nums"
              aria-label="Ends"
              step={900}
              value={end}
              onChange={(event) => setEnd(event.target.value)}
            />
            <button type="button" className="btn btn-sm" disabled={!canAdd} onClick={addItem}>
              <Plus />
              Add
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
