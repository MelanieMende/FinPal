/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import { tradeRepublicPortfolioExport } from './tradeRepublicPortfolioExport';

it('exports instrument types and queries each unique depot for open orders in the same session', () => {
  const harness = String.raw`
import asyncio, csv, json, sys, tempfile, types
from pathlib import Path
api = types.ModuleType('pytr.api')
class API:
    def __init__(self): self.calls = []
    async def subscribe(self, payload):
        self.calls.append(payload)
        if payload['type'] == 'accountPairs':
            data = {'accounts': [{'securitiesAccountNumber': 'A'}, {'securitiesAccountNumber': 'A'}, {'securitiesAccountNumber': 'B'}, {'cashAccountNumber': 'cash'}]}
        else:
            raise AssertionError('The import must not query the legacy orders endpoint')
        self.reply = ('sub', payload, data)
        return 'sub'
    async def unsubscribe(self, sid): assert sid == 'sub'
    async def recv(self): return self.reply
api.TradeRepublicApi = API
portfolio = types.ModuleType('pytr.portfolio')
class Portfolio:
    async def portfolio_loop(self): self.write_csv()
    def write_csv(self):
        Path(self.output).write_text('Name;ISIN;quantity;price;avgCost;netValue\nBitcoin;BTC;1;100;80;100\nETP;ETP;1;100;80;100\nWrong;WRONG;1;100;80;100\n', encoding='utf-8')
portfolio.Portfolio = Portfolio
main = types.ModuleType('pytr.main')
main.main = lambda: None
sys.modules.update({'pytr': types.ModuleType('pytr'), 'pytr.api': api, 'pytr.portfolio': portfolio, 'pytr.main': main})
namespace = {'__name__': 'test'}
exec(json.loads(sys.stdin.read()), namespace)

class FakeResponse:
    status_code = 200
    def __init__(self, depot, page): self.depot = depot; self.page = page
    def json(self):
        if self.depot == 'B':
            return {'orders': [], 'total': 0}
        if self.page == 2:
            return {'orders': [{'id':'sale-2', 'status':'PARTIALLY_FILLED', 'instrumentId':'DE0008430026', 'side':'SELL'}], 'total': 3}
        return {'orders': [
            {'id':'sale-1', 'status':'OPEN', 'instrumentId':'US0530151036', 'side':'SELL'},
            {'id':'past', 'status':'CANCELLED', 'instrumentId':'DE0008430026'},
        ], 'total': 3}

class FakeWebSession:
    cookies = []
    def __init__(self): self.calls = []
    def get(self, url, *, params, headers, timeout, allow_redirects):
        assert url == 'https://api.traderepublic.com/web-trading-gateway/api/customer/v1/orders'
        assert params['pageSize'] == 100 and not allow_redirects
        self.calls.append((params['secAccNo'], params['page']))
        return FakeResponse(params['secAccNo'], params['page'])

async def check():
    client = API()
    client._websession = FakeWebSession()
    for key, response in [('BTC', {'isin':'BTC','typeId':'crypto'}), ('ETP', {'id':'ETP','type':'etp'}), ('WRONG', {'isin':'BTC','typeId':'crypto'})]:
        client.reply = ('sub', {'type':'instrument','id':key}, response)
        await client.recv()
    with tempfile.TemporaryDirectory() as directory:
        instance = Portfolio()
        instance.output = str(Path(directory) / 'portfolio.csv')
        instance.positions = [{'instrumentId': key, 'price': 100} for key in ['BTC','ETP','WRONG']]
        instance.tr = client
        await instance.portfolio_loop()
        with open(instance.output, encoding='utf-8') as handle: rows = list(csv.DictReader(handle, delimiter=';'))
        assert [row['instrumentType'] for row in rows] == ['crypto', 'etp', '']
        orders_file = Path(instance.output).with_suffix('.orders.json')
        reply = json.loads(orders_file.read_text(encoding='utf-8'))
        assert [[order['instrumentId'] for order in page] for page in reply['pages']] == [['US0530151036', 'DE0008430026'], []]
        assert all(order['side'] == 'SELL' for order in reply['pages'][0])
        assert reply['coverage'] == {'depots': 2, 'ordersRead': 3}
        assert client.calls == [{'type': 'accountPairs'}]
        assert client._websession.calls == [('A', 1), ('A', 2), ('B', 1)]
        client._websession.get = lambda *args, **kwargs: types.SimpleNamespace(status_code=403)
        await instance.portfolio_loop()
        assert json.loads(orders_file.read_text(encoding='utf-8')) == {'error': 'orders-http-403'}
        async def failed_subscribe(payload): raise RuntimeError('account fetch failed')
        instance.tr.subscribe = failed_subscribe
        orders_file.unlink()
        Path(instance.output).unlink()
        await instance.portfolio_loop()
        assert Path(instance.output).is_file()
        assert json.loads(orders_file.read_text(encoding='utf-8')) == {'error': 'accounts-unavailable'}
asyncio.run(check())
`;
  const result = spawnSync('python', ['-c', harness], { input: JSON.stringify(tradeRepublicPortfolioExport), encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
});
