/** Whether the Enable all / Disable all buttons are shown (and enabled): only while global Auto update is on. */
export function bulkButtonsVisible(settings : { autoUpdate? : unknown } | null | undefined) : boolean {
    return settings?.autoUpdate === true;
}
