// Shared by the portfolio export and the trading worker. Call with no other
// subscriptions running on the same connection.
export const tradeRepublicBrokerQueries = `
async def broker_subscription(client, payload):
    sid = await client.subscribe(payload)
    try:
        while True:
            received, _, data = await asyncio.wait_for(client.recv(), 20)
            if received == sid:
                return data
    finally:
        try:
            await client.unsubscribe(sid)
        except Exception:
            pass

def orders_subscription(account, terminated=False):
    return {'type': 'orders', 'terminated': terminated, 'secAccNo': account}
`;
