/* unpaywall: client-side behaviour.
 *
 * Vanilla JS, no dependencies, no build step.
 * All API-provided text is inserted with textContent (never innerHTML), so
 * untrusted strings cannot become markup. URLs are restricted to safe schemes,
 * and plain email addresses are converted to mailto: before being used.
 */
(function () {
  'use strict';

  // ---------- DOM references ----------

  var form = document.getElementById('search-form');
  var input = document.getElementById('paper-title');
  var submitButton = document.getElementById('submit-button');
  var messageEl = document.getElementById('message');
  var resultsEl = document.getElementById('results');
  var progressEl = document.getElementById('progress');
  var progressFill = document.getElementById('progress-fill');
  var progressLabel = document.getElementById('progress-label');
  var progressNote = document.getElementById('progress-note');

  var ENDPOINT = '/unpaywall/api/search';

  // ---------- Small DOM and safety helpers ----------

  // Create an element, optionally with a class and a text node.
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  // Only allow http(s) and mailto links from API data.
  function safeUrl(raw) {
    if (typeof raw !== 'string') return '';
    var value = raw.trim();
    return /^(https?:|mailto:)/i.test(value) ? value : '';
  }

  // Accept a bare "name@example.edu" or an existing mailto: and return a
  // mailto: URL. Anything malformed is dropped rather than rendered as a link.
  function toMailto(raw) {
    if (typeof raw !== 'string') return '';
    var value = raw.trim();
    if (/^mailto:/i.test(value)) return safeUrl(value);
    return /^[^\s@]+@[^\s@]+$/.test(value) ? 'mailto:' + value : '';
  }

  // Strip the mailto: prefix so address labels read naturally.
  function displayAddress(address) {
    return String(address || '').replace(/^mailto:/i, '');
  }

  // Create an anchor. External http(s) links open in a new, safe tab.
  function link(href, text, className) {
    var url = safeUrl(href);
    var a = el('a', className, text);
    if (url) {
      a.href = url;
      if (/^https?:/i.test(url)) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      }
    }
    return a;
  }

  // Append text in pieces, wrapping our own placeholders in highlighted
  // <mark> elements. All text is added as text nodes, never as HTML.
  function appendText(parent, text) {
    var value = String(text);
    var pattern = /(\[Your Name\]|\[Author\]|\[author email\])/g;
    var last = 0;
    var match;

    while ((match = pattern.exec(value)) !== null) {
      if (match.index > last) {
        parent.appendChild(document.createTextNode(value.slice(last, match.index)));
      }
      parent.appendChild(el('mark', 'placeholder', match[0]));
      last = match.index + match[0].length;
    }
    if (last < value.length) {
      parent.appendChild(document.createTextNode(value.slice(last)));
    }
  }

  // ---------- Feedback state ----------

  function clearFeedback() {
    messageEl.textContent = '';
    messageEl.className = 'message';
  }

  function showMessage(text, kind) {
    messageEl.textContent = text;
    messageEl.className = 'message' + (kind ? ' ' + kind : '');
  }

  function setLoading(isLoading) {
    submitButton.disabled = isLoading;
    submitButton.textContent = isLoading ? 'Searching…' : 'Find paper';
    input.readOnly = isLoading;
    if (!isLoading) clearFeedback();
  }

  function clearResults() {
    resultsEl.textContent = '';
  }

  // Move focus to the new result heading so keyboard and screen reader users
  // land on the answer instead of staying in the submitted input.
  function focusResult(heading) {
    try {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    } catch (e) {
      heading.tabIndex = -1;
      heading.focus();
    }
  }

  // ---------- Shared paper header ----------

  function appendPaperHeader(frag, paper) {
    var heading = el('h2', 'paper-title', paper.title || 'Untitled paper');
    frag.appendChild(heading);

    var metaParts = [];
    if (paper.year) metaParts.push(String(paper.year));
    if (paper.authors && paper.authors.length) metaParts.push(paper.authors.join(', '));
    if (metaParts.length) frag.appendChild(el('p', 'meta', metaParts.join(' · ')));

    return heading;
  }

  // ---------- "oa": render every open-access source ----------

  // Prefer the full oaSources list, fall back to the legacy flat fields.
  function collectSources(data) {
    var sources = Array.isArray(data.oaSources)
      ? data.oaSources.filter(function (s) { return s && safeUrl(s.url); })
      : [];

    if (sources.length) return sources;

    var pdf = safeUrl(data.pdfUrl);
    var landing = safeUrl(data.oaUrl);
    var legacy = [];
    if (pdf) legacy.push({ url: pdf, kind: 'pdf', source: data.source });
    if (landing && landing !== pdf) {
      legacy.push({ url: landing, kind: 'landing', source: data.source });
    }
    return legacy;
  }

  // Shared source list used by both the OA result and the email fallback, so
  // unverified candidate links are visible either way: a blocked PDF link is
  // often still worth opening by hand in a real browser.
  function renderSourceList(sources) {
    var container = el('div', 'oa-sources');
    var list = el('ul', 'oa-list');
    sources.forEach(function (item) {
      var url = safeUrl(item.url);
      if (!url) return;
      var isPdf = item.kind === 'pdf';
      var row = el('li', 'oa-item');
      row.appendChild(link(url, isPdf ? 'PDF ↗' : 'View source ↗', 'oa-link'));
      if (item.verified === false) {
        row.appendChild(el('span', 'oa-unverified', 'Unverified'));
      }
      list.appendChild(row);
    });
    container.appendChild(list);
    return container;
  }

  function renderOpenAccess(data) {
    var paper = data.paper || {};
    var frag = document.createDocumentFragment();
    var heading = appendPaperHeader(frag, paper);

    var sources = collectSources(data);
    if (!sources.length) {
      frag.appendChild(el(
        'p',
        'muted',
        'No open-access link was found for this paper. You can try searching again with a more complete title.'
      ));
    } else {
      frag.appendChild(renderSourceList(sources));
    }

    resultsEl.appendChild(frag);
    focusResult(heading);
  }

  // ---------- "email": render every contact ----------

  // Find an address across all contacts, preferring verified then likely.
  function findAddress(contacts, trust) {
    for (var i = 0; i < contacts.length; i++) {
      var emails = Array.isArray(contacts[i].emails) ? contacts[i].emails : [];
      for (var j = 0; j < emails.length; j++) {
        var email = emails[j];
        if (email && email.trust === trust) {
          var mailto = toMailto(email.address);
          if (mailto) return mailto;
        }
      }
    }
    return '';
  }

  // Stop the backend's duplicate search link from appearing twice: skip any
  // contactLinks entry labelled as an email search or pointing at a Google
  // search. The UI supplies exactly one big search action of its own.
  function isDuplicateSearch(entry) {
    var label = String(entry.label || '');
    if (/search for their email/i.test(label)) return true;

    var url = safeUrl(entry.url);
    return /^https?:\/\/(?:www\.)?google\.com(?:\/|$)/i.test(url) ||
      /google\.com\/search/i.test(url);
  }

  function searchUrlFor(contact, skippedUrls) {
    var url = safeUrl(contact.emailSearchUrl);
    if (url) return url;
    if (skippedUrls.length) return skippedUrls[0];
    // Guarantee an action even if the backend omits the search URL.
    if (contact.name) {
      return 'https://www.google.com/search?q=' +
        encodeURIComponent(contact.name + ' email');
    }
    return '';
  }

  function renderContacts(contacts) {
    var container = el('div', 'contacts');

    if (!contacts.length) {
      container.appendChild(el('p', 'muted', 'No contact details were available for this paper.'));
      return container;
    }

    contacts.forEach(function (contact) {
      var card = el('div', 'contact-card');
      card.appendChild(el('p', 'author-name', contact.name || 'Corresponding author'));
      if (contact.institution) {
        card.appendChild(el('p', 'author-institution', contact.institution));
      }

      // Every email gets a mailto: link, labelled by its trust level.
      var emails = Array.isArray(contact.emails) ? contact.emails : [];
      var hasEmail = false;
      emails.forEach(function (entry) {
        if (!entry) return;
        var mailto = toMailto(entry.address);
        if (!mailto) return;

        hasEmail = true;
        var row = el('div', 'email-row');
        row.appendChild(link(mailto, displayAddress(mailto), 'email-link'));

        if (entry.trust === 'likely') {
          row.appendChild(el('span', 'likely-label', 'Unverified'));
        } else if (entry.trust === 'verified') {
          row.appendChild(el('span', 'verified-note', 'verified'));
        }

        card.appendChild(row);
      });

      // Profile links are not shown. Keep only any Google search URL the
      // backend attached, as a fallback for the search action below.
      var skippedSearchUrls = [];
      var contactLinks = Array.isArray(contact.contactLinks) ? contact.contactLinks : [];
      contactLinks.forEach(function (entry) {
        if (!entry) return;
        var url = safeUrl(entry.url);
        if (url && isDuplicateSearch(entry)) skippedSearchUrls.push(url);
      });

      // Exactly one prominent search action per contact.
      var search = searchUrlFor(contact, skippedSearchUrls);
      if (search) {
        var actions = el('div', 'contact-actions');
        if (!hasEmail) {
          actions.appendChild(el('p', 'no-email-note', 'No email address found for this author.'));
        }
        actions.appendChild(link(search, 'Search for their email ↗', 'search-email-button'));
        card.appendChild(actions);
      }

      container.appendChild(card);
    });

    return container;
  }

  // ---------- Example email composition ----------

  // Build the email as plain text. Placeholders are our own literal strings.
  function buildEmail(opts) {
    var to = displayAddress(opts.to) || '[author email]';
    var title = opts.title || 'your paper';
    var year = opts.year ? ' (' + opts.year + ')' : '';
    var name = opts.name || '';
    var greeting = 'Dear ' + (name || '[Author]');
    var subject = 'Request for a copy of your paper: ' + title;

    var body = [
      greeting,
      'My name is [Your Name]. I am currently working on a research project, and your paper \u201c' + title + '\u201d' + year + ' would be very helpful.',
      'Unfortunately, I was not able to find a free version online. Would you be willing to share a PDF of the research paper or send me a link to a copy? I would be very grateful for the help.',
      'Sincerely,',
      '',
      '[Your Name]'
    ];

    return {
      to: to,
      subject: subject,
      body: body,
      plainText: 'To: ' + to + '\nSubject: ' + subject + '\n\n' + body.join('\n\n')
    };
  }

  function emailField(label, value) {
    var row = el('div', 'email-field');
    row.appendChild(el('span', 'field-label', label));
    var fieldValue = el('span', 'field-value');
    appendText(fieldValue, value);
    row.appendChild(fieldValue);
    return row;
  }

  function renderEmailCard(email) {
    var card = el('div', 'email-card');
    card.appendChild(el('h3', 'card-header', 'Example email'));
    card.appendChild(emailField('To', email.to));
    card.appendChild(emailField('Subject', email.subject));

    var bodyArea = el('div', 'email-body');
    email.body.forEach(function (paragraph) {
      var p = el('p');
      appendText(p, paragraph);
      bodyArea.appendChild(p);
    });
    card.appendChild(bodyArea);

    return card;
  }

  function renderEmail(data) {
    var paper = data.paper || {};
    var contacts = Array.isArray(data.contacts) ? data.contacts.filter(Boolean) : [];
    var frag = document.createDocumentFragment();

    var linksFirst = collectSources(data);
    var heading = null;
    if (!linksFirst.length) {
      heading = el('h2', 'status-title', 'No free version found, email the author');
      frag.appendChild(heading);
    }

    // Links first, before the email placeholder. Unverified links are still
    // worth showing: publisher walls block our server, not necessarily
    // yours. They are labelled unverified.
    if (linksFirst.length) {
      frag.appendChild(renderSourceList(linksFirst));
    }

    frag.appendChild(renderContacts(contacts));

    // One example email: addressed to the first verified address across all
    // contacts, otherwise the first likely one, otherwise left as a highlight-
    // ed placeholder. It is written for the first contact only, while every
    // contact remains visible above.
    // Only a confirmed address goes in the To box. A guessed address is
    // shown as Unverified instead of being presented as the author's email.
    var verifiedTo = findAddress(contacts, 'verified');
    var likelyTo = findAddress(contacts, 'likely');
    var to = verifiedTo || (likelyTo ? 'Unverified' : '');
    var email = buildEmail({
      title: paper.title || 'your paper',
      year: paper.year,
      name: contacts.length ? contacts[0].name : '',
      to: to
    });
    frag.appendChild(renderEmailCard(email));

    resultsEl.appendChild(frag);
    focusResult(heading || frag.querySelector('.card-header'));
  }

  // ---------- No results, unknown statuses and errors ----------

  function renderOther(data) {
    var text = (data && (data.message || data.error)) ||
      'No results found for that title. Try a different or more complete title.';
    showMessage(text);
  }

  function render(data) {
    clearFeedback();
    if (data.status === 'oa') return renderOpenAccess(data);
    if (data.status === 'email') return renderEmail(data);
    return renderOther(data);
  }

  // ---------- Search ----------

  var STAGES = [
    'Finding the right paper',
    'Reading the paper details',
    'Searching for free copies',
    'Checking the links work',
    'Opening links in a real browser',
    'Looking for author contact',
    'Almost done'
  ];
  var progressTimer = null;

  function newJobId() {
    var bytes = new Uint8Array(8);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.prototype.map.call(bytes, function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }

  function applyStage(text) {
    var index = STAGES.indexOf(text);
    if (index < 0) return;
    progressFill.style.width = Math.round(((index + 1) / STAGES.length) * 100) + '%';
    if (progressLabel.textContent !== text) progressLabel.textContent = text;
    // Link verification and the browser fallback are the slow stages. Say so
    // up front instead of leaving a minute of silence.
    if (progressNote) {
      progressNote.hidden = !(index >= 3 && index <= 4);
    }
  }

  function startProgress(id) {
    stopProgress();
    progressEl.hidden = false;
    progressFill.style.width = '4%';
    progressLabel.textContent = STAGES[0];
    var tick = function () {
      fetch('/unpaywall/api/progress?id=' + encodeURIComponent(id), { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (data) { if (data && data.text) applyStage(data.text); })
        .catch(function () {});
    };
    tick();
    progressTimer = window.setInterval(tick, 350);
  }

  function stopProgress() {
    if (progressTimer) {
      window.clearInterval(progressTimer);
      progressTimer = null;
    }
    progressEl.hidden = true;
    progressFill.style.width = '0%';
    if (progressNote) progressNote.hidden = true;
  }

  function runSearch(title) {
    setLoading(true);
    var id = newJobId();
    startProgress(id);

    fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title, jobId: id })
    })
      .then(function (response) {
        // Parse defensively: a non-JSON error body should not hide the status.
        return response.json().catch(function () { return null; }).then(function (data) {
          if (!response.ok) {
            var message = (data && (data.error || data.message)) ||
              'The search service returned an error (' + response.status + ').';
            throw new Error(message);
          }
          return data;
        });
      })
      .then(function (data) {
        if (!data || typeof data !== 'object') {
          throw new Error('The search service returned an unexpected response.');
        }
        render(data);
      })
      .catch(function (err) {
        // TypeError here almost always means a network or CORS failure.
        if (err instanceof TypeError) {
          showMessage('Could not reach the search service. Please check your connection and try again.', 'error');
        } else {
          showMessage(err && err.message ? err.message : 'Something went wrong. Please try again.', 'error');
        }
      })
      .then(function () {
        stopProgress();
        setLoading(false);
      });
  }

  // ---------- Events ----------

  form.addEventListener('submit', function (event) {
    event.preventDefault();

    var title = input.value.trim();
    clearResults();
    clearFeedback();

    if (!title) {
      showMessage('Please enter a paper title to search.', 'error');
      input.focus();
      return;
    }

    runSearch(title);
  });
})();
