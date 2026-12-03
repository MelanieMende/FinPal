import { tradeRepublicBrokerQueries } from './tradeRepublicBrokerQueries';

// Run the existing pytr portfolio command in the same isolated session, preserving
// the timestamp of the exact last-price tick used by its CSV export.
export const tradeRepublicPortfolioExport = `
import asyncio
import csv
import json
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote
from pytr.api import TradeRepublicApi
from pytr.portfolio import Portfolio
from pytr.main import main

ticks = {}
instruments = {}
original_recv = TradeRepublicApi.recv
original_write_csv = Portfolio.write_csv
original_portfolio_loop = Portfolio.portfolio_loop

${tradeRepublicBrokerQueries}

class OrderExportError(Exception):
    pass

def order_items(value):
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        for key in ('items', 'orders', 'data'):
            if isinstance(value.get(key), list):
                return value[key]
    raise OrderExportError('order-format')

def order_key(order):
    if isinstance(order, dict):
        for key in ('orderId', 'id'):
            if isinstance(order.get(key), str) and order[key].strip():
                return order[key]
    raise OrderExportError('order-format')

def orders_page(client, depot, page, page_size):
    headers = {
        'X-Tr-Platform': 'web-pro',
        'Origin': 'https://app.traderepublic.com',
        'Referer': 'https://app.traderepublic.com/',
        'Accept': 'application/json',
    }
    device_info = getattr(client, '_device_info', None)
    if isinstance(device_info, str) and device_info:
        headers['X-TR-Device-Info'] = device_info
    for cookie in client._websession.cookies:
        if cookie.name == 'XSRF-TOKEN' and cookie.domain.lstrip('.') in ('traderepublic.com', 'api.traderepublic.com') and not cookie.is_expired():
            headers['X-XSRF-TOKEN'] = unquote(cookie.value)
    response = client._websession.get(
        'https://api.traderepublic.com/web-trading-gateway/api/customer/v1/orders',
        params={'secAccNo': depot, 'page': page, 'pageSize': page_size, 'sort': 'orderUpdatedAt,desc'},
        headers=headers, timeout=8, allow_redirects=False,
    )
    if response.status_code != 200:
        raise OrderExportError('orders-http-' + str(response.status_code))
    payload = response.json()
    total = payload.get('total') if isinstance(payload, dict) else None
    return order_items(payload), total if type(total) is int and total >= 0 else None

def is_open_order(order):
    status = str(order.get('status') or order.get('state') or '').replace('_', '').replace('-', '').lower()
    if status in ('open', 'opened', 'partiallyfilled', 'received'):
        return True
    if status in ('closed', 'executed', 'filled', 'cancelled', 'canceled', 'expired', 'rejected'):
        return False
    if any(order.get(field) for field in ('closedAt', 'executedAt', 'cancelledAt', 'canceledAt', 'expiredAt', 'rejectedAt')):
        return False
    if not status and order.get('submittedAt'):
        return True
    raise OrderExportError('order-format')

async def open_orders_for_depot(client, depot):
    page = 1
    page_size = 100
    seen = set()
    orders = []
    while True:
        items, total = await asyncio.to_thread(orders_page, client, depot, page, page_size)
        for order in items:
            key = order_key(order)
            if key in seen:
                raise OrderExportError('order-format')
            seen.add(key)
            if is_open_order(order):
                orders.append(order)
        if total is not None:
            if len(seen) == total:
                return orders, len(seen)
            if len(seen) > total or not items:
                raise OrderExportError('order-format')
        elif len(items) < page_size:
            return orders, len(seen)
        page += 1

async def fetch_open_orders(client):
    try:
        accounts = await broker_subscription(client, {'type': 'accountPairs'})
    except Exception:
        raise OrderExportError('accounts-unavailable') from None
    if not isinstance(accounts, dict) or not isinstance(accounts.get('accounts'), list):
        raise OrderExportError('account-format')
    depots = list(dict.fromkeys(
        account['securitiesAccountNumber'] for account in accounts['accounts']
        if isinstance(account, dict) and isinstance(account.get('securitiesAccountNumber'), str)
        and account['securitiesAccountNumber'].strip()
    ))
    if not depots:
        raise OrderExportError('account-format')
    pages = []
    orders_read = 0
    for depot in depots:
        orders, count = await open_orders_for_depot(client, depot)
        pages.append(orders)
        orders_read += count
    return pages, {'depots': len(depots), 'ordersRead': orders_read}

async def portfolio_loop(self):
    if self.output is not None:
        orders_file = Path(self.output).with_suffix('.orders.json')
        try:
            pages, coverage = await asyncio.wait_for(fetch_open_orders(self.tr), 20)
            result = {
                'pages': pages,
                'fetchedAt': datetime.now(timezone.utc).isoformat(),
                'coverage': coverage,
            }
        except OrderExportError as error:
            result = {'error': str(error)}
        except TimeoutError:
            result = {'error': 'orders-timeout'}
        except Exception:
            result = {'error': 'orders-unavailable'}
        try:
            orders_file.write_text(json.dumps(result), encoding='utf-8')
        except OSError:
            pass
    await original_portfolio_loop(self)

async def recv(self):
    item = await original_recv(self)
    _, subscription, response = item
    if subscription.get('type') == 'instrument' and isinstance(response, dict):
        key = subscription.get('id', '')
        if key and (response.get('isin') or response.get('id')) == key:
            instruments[key] = response.get('typeId') or response.get('type') or ''
    if subscription.get('type') == 'ticker':
        key = subscription.get('id', '')
        last = response.get('last', {})
        if key and key not in ticks and isinstance(last, dict):
            ticks[key] = {'price': last.get('price'), 'time': last.get('time')}
    return item

def write_csv(self):
    original_write_csv(self)
    if self.output is None:
        return
    metadata = {}
    for pos in self.positions:
        isin = pos['instrumentId']
        exchanges = pos.get('exchangeIds', [])
        exchange = exchanges[0] if exchanges else ''
        tick = ticks.get(isin + '.' + exchange, {})
        stamp = ''
        raw_time = tick.get('time')
        try:
            # TR last.time is Unix milliseconds, not the message reception time.
            millis = int(raw_time)
            raw_price = Decimal(str(tick.get('price')))
            exported_price = Decimal(str(pos['price']))
            matches = raw_price == exported_price or raw_price / 100 == exported_price
            if matches and not isinstance(raw_time, bool) and 946684800000 <= millis <= int(datetime.now(timezone.utc).timestamp() * 1000):
                stamp = datetime.fromtimestamp(millis / 1000, timezone.utc).isoformat().replace('+00:00', 'Z')
        except (ValueError, TypeError, ArithmeticError, OverflowError):
            pass
        metadata[isin] = (stamp, exchange, instruments.get(isin, ''))
    path = Path(self.output)
    with path.open(encoding='utf-8', newline='') as handle:
        rows = list(csv.DictReader(handle, delimiter=';'))
    if not rows:
        return
    columns = list(dict.fromkeys(list(rows[0]) + ['quoteAsOf', 'exchange', 'instrumentType']))
    with path.open('w', encoding='utf-8', newline='') as handle:
        writer = csv.DictWriter(handle, fieldnames=columns, delimiter=';')
        writer.writeheader()
        for row in rows:
            row['quoteAsOf'], row['exchange'], row['instrumentType'] = metadata.get(row['ISIN'], ('', '', ''))
            writer.writerow(row)

TradeRepublicApi.recv = recv
Portfolio.portfolio_loop = portfolio_loop
Portfolio.write_csv = write_csv
if __name__ == '__main__':
    main()
`;
