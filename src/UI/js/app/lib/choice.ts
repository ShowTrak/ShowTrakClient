// A choice between a few settings: a row of buttons, each carrying the choice it
// stands for in an attribute of its own.
import { onOnly } from './dom';

function ChoiceButtons(Attribute: string): NodeListOf<HTMLButtonElement> {
  return document.querySelectorAll<HTMLButtonElement>(`[${Attribute}]`);
}

export function RenderChoice(Attribute: string, Chosen: string): void {
  for (const Button of ChoiceButtons(Attribute)) {
    Button.setAttribute('aria-checked', String(Button.getAttribute(Attribute) === Chosen));
  }
}

export function BindChoice(
  Attribute: string,
  Choose: (Value: string) => Promise<void> | void
): void {
  for (const Button of ChoiceButtons(Attribute)) {
    onOnly(Button, 'click', () => {
      void Choose(Button.getAttribute(Attribute) || '');
    });
  }
}
