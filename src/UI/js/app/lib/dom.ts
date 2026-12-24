/**
 * The handful of DOM operations the config window needs - what it used jQuery
 * for.
 *
 * Every helper accepts a missing element and does nothing: a stale id must never
 * break the rest of the render.
 */
import type { Tone } from './status-models';

export function byId<T extends HTMLElement = HTMLElement>(Id: string): T | null {
  return document.getElementById(Id) as T | null;
}

/** Set the element's text (never markup). */
export function setText(Element: Element | null, Text: string): void {
  if (Element) Element.textContent = Text;
}

/** Show `Message` in the element, or empty and hide it with null. */
export function setNotice(Element: HTMLElement | null, Message: string | null): void {
  if (!Element) return;
  Element.hidden = Message === null;
  setText(Element, Message ?? '');
}

/** The colour the element's status dot takes (index.css). */
export function setTone(Element: HTMLElement | null, Tone: Tone): void {
  if (Element) Element.dataset.tone = Tone;
}

/** An input's current value, as a string. */
export function valueOf(Element: HTMLInputElement | null): string {
  return Element ? String(Element.value || '') : '';
}

export function setValue(Element: HTMLInputElement | null, Value: string | number): void {
  if (Element) Element.value = String(Value);
}

/**
 * Bind `Handler` as THE handler for `Event` on the element, replacing whatever
 * this function bound there before - jQuery's `.off(event).on(event, fn)`.
 */
const Bound = new WeakMap<Element, Map<string, EventListener>>();

export function onOnly(Element: Element | null, Event: string, Handler: EventListener): void {
  if (!Element) return;
  let ByEvent = Bound.get(Element);
  if (!ByEvent) {
    ByEvent = new Map();
    Bound.set(Element, ByEvent);
  }
  const Previous = ByEvent.get(Event);
  if (Previous) Element.removeEventListener(Event, Previous);
  Element.addEventListener(Event, Handler);
  ByEvent.set(Event, Handler);
}
