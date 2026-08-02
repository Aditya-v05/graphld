/**
 * Fills in what jsdom does not implement.
 *
 * `scrollIntoView` exists in every browser we ship to; jsdom simply has no layout, so it
 * omits it. Stubbing it here keeps the gap in the test environment where it belongs, rather
 * than adding a feature check to shipping code that would imply a doubt that does not
 * exist.
 */
if (typeof Element !== 'undefined' && Element.prototype.scrollIntoView === undefined) {
  Element.prototype.scrollIntoView = function scrollIntoView(): void {
    /* jsdom has no layout; nothing to do */
  };
}
