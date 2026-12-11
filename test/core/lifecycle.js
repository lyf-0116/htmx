describe('Lifecycle race and cleanup regressions', function() {
  var HTMX_HISTORY_CACHE_NAME = 'htmx-history-cache'
  var HTMX_CURRENT_PATH_NAME = 'htmx-current-path-for-history'
  var server

  function wait(ms) {
    return new Promise(function(resolve) {
      setTimeout(resolve, ms)
    })
  }

  beforeEach(function() {
    server = makeServer()
    clearWorkArea()
    sessionStorage.removeItem(HTMX_HISTORY_CACHE_NAME)
    sessionStorage.removeItem(HTMX_CURRENT_PATH_NAME)
  })

  afterEach(function() {
    server.restore()
    clearWorkArea()
    sessionStorage.removeItem(HTMX_HISTORY_CACHE_NAME)
    sessionStorage.removeItem(HTMX_CURRENT_PATH_NAME)
  })

  it('shows the result of the last concurrent trigger when responses arrive out of order', function() {
    server.respondWith('GET', '/lifecycle-first', 'First result')
    server.respondWith('GET', '/lifecycle-last', 'Last result')

    make('<div id="lifecycle-race-target"></div>')
    make('<button id="lifecycle-first-button" hx-get="/lifecycle-first" hx-target="#lifecycle-race-target">First</button>')
    make('<button id="lifecycle-last-button" hx-get="/lifecycle-last" hx-target="#lifecycle-race-target">Last</button>')

    byId('lifecycle-first-button').click()
    byId('lifecycle-last-button').click()

    server.requests.length.should.equal(2)
    server.requests[1].respond(200, {}, 'Last result')
    server.requests[0].respond(200, {}, 'First result')

    byId('lifecycle-race-target').textContent.should.equal('Last result')
  })

  it('routes a form error fragment to the configured error block', function() {
    var originalResponseHandling = htmx.config.responseHandling
    htmx.config.responseHandling = [
      { code: '200', swap: true },
      { code: '[45]..', swap: true, error: true, target: '#lifecycle-form-error' }
    ]

    try {
      server.respondWith('POST', '/lifecycle-form', [
        422,
        { 'Content-Type': 'text/html' },
        '<p class="lifecycle-error-message">Name is required</p>'
      ])

      make('<form id="lifecycle-form" hx-post="/lifecycle-form">' +
        '<input name="name" value="">' +
        '<button type="submit">Save</button>' +
        '<div id="lifecycle-form-error"></div>' +
        '</form>')

      byId('lifecycle-form').querySelector('button').click()
      server.respond()

      var errorBlock = byId('lifecycle-form-error')
      errorBlock.querySelector('.lifecycle-error-message').textContent.should.equal('Name is required')
      should.exist(byId('lifecycle-form'))
      should.exist(byId('lifecycle-form').querySelector('input'))
      getWorkArea().querySelectorAll('.lifecycle-error-message').length.should.equal(1)
    } finally {
      htmx.config.responseHandling = originalResponseHandling
    }
  })

  it('initializes a batch of interactive elements once without duplicate handlers', function() {
    var root = make('<div id="lifecycle-batch-root"></div>')
    var html = ''
    for (var i = 0; i < 100; i++) {
      html += '<button type="button" id="lifecycle-batch-' + i + '" hx-get="/lifecycle-batch-' + i + '">Button ' + i + '</button>'
    }
    root.insertAdjacentHTML('beforeend', html)

    var addEventListenerSpy = sinon.spy(Element.prototype, 'addEventListener')
    htmx.process(root)
    var clickAdds = addEventListenerSpy.getCalls().filter(function(call) {
      return call.args[0] === 'click' &&
        call.thisValue instanceof Element &&
        String(call.thisValue.id).indexOf('lifecycle-batch-') === 0
    })
    clickAdds.length.should.equal(100)
    addEventListenerSpy.restore()

    var firstButton = byId('lifecycle-batch-0')
    firstButton['htmx-internal-data'].listenerInfos.length.should.equal(1)
    htmx.process(root)
    htmx.process(root)
    firstButton['htmx-internal-data'].listenerInfos.length.should.equal(1)
  })

  it('keeps restored history interactions working across fifty alternating restores', function() {
    var actionCount = 0
    server.respondWith('GET', '/lifecycle-history-action', function(xhr) {
      actionCount++
      xhr.respond(200, {}, 'Action ' + actionCount)
    })

    function page(which) {
      return '<div class="lifecycle-history-page" data-lifecycle-page="' + which + '">' +
        '<button type="button" class="lifecycle-history-action" hx-get="/lifecycle-history-action" hx-target="#lifecycle-history-result-' + which + '">Action ' + which + '</button>' +
        '<div id="lifecycle-history-result-' + which + '">Ready ' + which + '</div>' +
        '</div>'
    }

    sessionStorage.setItem(HTMX_HISTORY_CACHE_NAME, JSON.stringify([
      { url: '/lifecycle-history-a', content: page('a'), title: 'A', scroll: 0 },
      { url: '/lifecycle-history-b', content: page('b'), title: 'B', scroll: 0 }
    ]))
    htmx._('setCurrentPathForHistory')('/lifecycle-history-start')

    var previousPage = null
    for (var cycle = 0; cycle < 50; cycle++) {
      var which = cycle % 2 === 0 ? 'a' : 'b'
      var path = '/lifecycle-history-' + which
      htmx._('restoreHistory')(path)

      if (previousPage) {
        should.equal(previousPage['htmx-internal-data'].listenerInfos, undefined)
      }
      previousPage = getWorkArea().firstElementChild

      var currentPage = getWorkArea().querySelector('[data-lifecycle-page="' + which + '"]')
      currentPage.querySelector('.lifecycle-history-action').click()
      server.respond()

      var result = byId('lifecycle-history-result-' + which)
      result.textContent.should.equal('Action ' + actionCount)
      currentPage.querySelector('.lifecycle-history-action')['htmx-internal-data'].listenerInfos.length.should.equal(1)
    }

    server.requests.filter(function(request) {
      return request.url.indexOf('/lifecycle-history-action') >= 0
    }).length.should.equal(50)
  })

  it('keeps one polling timer per reinitialized polling element', function() {
    server.respondWith('GET', '/lifecycle-poll-reprocess', 'polled')
    var poller = make('<div id="lifecycle-poll-reprocess" hx-get="/lifecycle-poll-reprocess" hx-trigger="every 50ms" hx-swap="none"></div>')

    for (var i = 0; i < 50; i++) {
      poller.setAttribute('data-lifecycle-reprocess', String(i))
      htmx.process(poller)
    }

    var nodeData = poller['htmx-internal-data']
    nodeData.pollTimers.size.should.equal(1)
    nodeData.timeout.should.equal(Array.from(nodeData.pollTimers)[0])
    htmx._('cleanUpElement')(poller)
  })

  it('clears every polling chain when trigger specifications are removed', async function() {
    server.respondWith('GET', '/lifecycle-poll-chains', 'polled')
    var poller = make('<div id="lifecycle-poll-chains" hx-get="/lifecycle-poll-chains" hx-trigger="every 8ms, every 8ms" hx-swap="none"></div>')

    await wait(24)
    var requestsAtRemoval = server.requests.length
    poller.removeAttribute('hx-trigger')
    htmx.process(poller)

    await wait(120)
    server.requests.length.should.equal(requestsAtRemoval)
    server.respond()
    htmx._('cleanUpElement')(poller)
  })

  it('removes tracked button listeners and intersection observers during cleanup', function() {
    var disconnectSpy = sinon.spy(IntersectionObserver.prototype, 'disconnect')
    var removeEventListenerSpy = sinon.spy(Element.prototype, 'removeEventListener')

    var root = make('<div id="lifecycle-cleanup-root">' +
      '<form id="lifecycle-cleanup-form"><button type="submit">Save</button></form>' +
      '<div id="lifecycle-cleanup-observer" hx-trigger="intersect" hx-get="/lifecycle-observe"></div>' +
      '</div>')

    var form = byId('lifecycle-cleanup-form')
    var observerElement = byId('lifecycle-cleanup-observer')
    var observer = observerElement['htmx-internal-data'].intersectionObservers[0]

    htmx.swap(root, '<div id="lifecycle-cleanup-replacement">replaced</div>', { swapStyle: 'innerHTML' }, { contextElement: root })

    disconnectSpy.calledOn(observer).should.equal(true)
    var formListenerRemovals = removeEventListenerSpy.getCalls().filter(function(call) {
      return call.thisValue === form &&
        ['click', 'focusin', 'focusout'].indexOf(call.args[0]) >= 0
    })
    formListenerRemovals.length.should.equal(3)
    should.equal(form['htmx-internal-data'].listenerInfos, undefined)

    disconnectSpy.restore()
    removeEventListenerSpy.restore()
  })
})
