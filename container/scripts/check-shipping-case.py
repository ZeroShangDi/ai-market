"""Check trusted, inspected shipping.py snapshots from the collaboration exercise."""
import csv
import io
import runpy
import sys
from pathlib import Path


def expected(g, vip, step):
    if g <= 0:
        return -1
    charge = 800 - 300 * vip
    while g > 1000:
        charge += 200
        g -= step
    return charge


def check(folder):
    vectors = [tuple(map(int, row)) for row in csv.reader(io.StringIO(
        (folder / 'vectors.csv').read_text(encoding='utf-8'))) if row]
    if len(set(vectors)) < 8:
        raise ValueError('需要至少八组不同输入')
    versions = {}
    for name, step in [('original', 500), ('changed', 400)]:
        shipping = runpy.run_path(str(folder / (name + '.py')))['shipping']
        versions[step] = shipping
        for g in range(-2, 6001):
            for vip in (0, 1):
                actual = shipping(g, vip)
                if actual != expected(g, vip, step):
                    raise ValueError((name, g, vip, actual, expected(g, vip, step)))
        print(name, '12006 hidden inputs passed')
    for g, vip, cost in vectors:
        if vip not in (0, 1) or cost != versions[500](g, vip):
            raise ValueError(('invalid vector', g, vip, cost))
    print(len(vectors), 'original vectors passed')
    print('1401g non-member', versions[500](1401, 0), '->', versions[400](1401, 0))


if __name__ == '__main__':
    check(Path(sys.argv[1]))
