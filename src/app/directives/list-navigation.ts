import { Directive, ElementRef, inject } from '@angular/core';

/**
 * Adds ArrowUp/ArrowDown and Home/End item-level keyboard navigation to a semantic list (`role="list"`) while
 * preserving native Tab/Shift+Tab traversal across all interactive buttons in the list.
 *
 * Items must be marked with `[data-nav-item]`. Buttons may optionally specify `[data-nav-col]` to preserve column
 * focus when moving vertically, and `[data-nav-main]` as the fallback/default target button for an item.
 */
@Directive({
  selector: '[appListNavigation]',
  host: {
    '(keydown)': 'onKeyDown($event)',
  },
})
export class ListNavigation {
  private readonly hostElement = inject<ElementRef<HTMLElement>>(ElementRef);

  /**
   * Handles ArrowUp, ArrowDown, Home, and End keys to move focus between list items.
   *
   * @param event The keyboard event.
   */
  protected onKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }

    const handledKeys = ['ArrowUp', 'ArrowDown', 'Home', 'End'];
    if (!handledKeys.includes(event.key)) {
      return;
    }

    const innermost = event.composedPath()[0] as HTMLElement | undefined;
    const button = innermost?.closest('button') as HTMLButtonElement | null;
    if (!button || !this.hostElement.nativeElement.contains(button)) {
      return;
    }

    const currentItem = button.closest('[data-nav-item]') as HTMLElement | null;
    if (!currentItem) {
      return;
    }

    const items = this.getItems();
    const itemIndex = items.indexOf(currentItem);
    if (itemIndex === -1) {
      return;
    }

    let targetIndex = -1;
    let columnName = button.getAttribute('data-nav-col');

    if (event.key === 'ArrowUp') {
      targetIndex = itemIndex - 1;
    } else if (event.key === 'ArrowDown') {
      targetIndex = itemIndex + 1;
    } else if (event.key === 'Home') {
      targetIndex = 0;
      columnName = null;
    } else if (event.key === 'End') {
      targetIndex = items.length - 1;
      columnName = null;
    }

    if (targetIndex < 0 || targetIndex >= items.length) {
      return;
    }

    const targetButton = this.findTargetButtonInItem(items[targetIndex], columnName);
    if (targetButton && targetButton !== button) {
      event.preventDefault();
      targetButton.focus();
      if (typeof targetButton.scrollIntoView === 'function') {
        targetButton.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }

  private getItems(): HTMLElement[] {
    return Array.from(this.hostElement.nativeElement.querySelectorAll<HTMLElement>('[data-nav-item]'))
      .filter((item) => this.isElementVisible(item));
  }

  private getItemButtons(item: HTMLElement): HTMLButtonElement[] {
    return Array.from(item.querySelectorAll<HTMLButtonElement>('button'))
      .filter((button) => !button.disabled && this.isElementVisible(button));
  }

  private findTargetButtonInItem(item: HTMLElement, columnName: string | null): HTMLButtonElement | null {
    const itemButtons = this.getItemButtons(item);
    if (itemButtons.length === 0) {
      return null;
    }

    if (columnName) {
      const matchingColumn = itemButtons.find((button) => button.getAttribute('data-nav-col') === columnName);
      if (matchingColumn) {
        return matchingColumn;
      }
    }

    return itemButtons.find((button) => button.hasAttribute('data-nav-main')) ?? itemButtons[0];
  }

  private isElementVisible(element: HTMLElement): boolean {
    if (typeof element.checkVisibility === 'function') {
      return element.checkVisibility();
    }
    return true;
  }
}
