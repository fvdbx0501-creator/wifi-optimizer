import runpy, unittest
from unittest.mock import patch
from pathlib import Path
m=runpy.run_path(str(Path(__file__).with_name("wifi-advisor.py")),run_name="wifiadvisor")
rank,score,Guard=m['rank'],m['score'],m['Guard']
r=('demo0','ap',11,20,2462); r1=('demo0','ap',1,20,2412)
class Test(unittest.TestCase):
    def test_overlap(self):
        self.assertGreater(score(2412,20,[(2,70)]),score(2437,20,[(2,70)]))
    def test_stay_tie(self):
        self.assertIsNone(rank(r,[(2,65),(2,35)])[0])
    def test_empty(self):
        self.assertIsNone(rank(r,[])[0])
    def test_strong(self):
        self.assertIn(rank(r1,[(2,65),(2,35)])[0],((6,20),(11,20)))
    def test_keep_when_healthy(self):
        g=Guard()
        for i in range(7): self.assertEqual('держать', g.observe(r,i,0,(1,20),False,i))
    def test_stale_unknown(self):
        g=Guard()
        for age in (301,-1,float('inf')): self.assertEqual('держать',g.observe(r,10,age,(1,20),True,50))
    def test_repeated_cache(self):
        g=Guard()
        for i in range(5): self.assertIn('1/3',g.observe(r,100,10,(1,20),True,i))
    def test_separate_scans_pause(self):
        g=Guard()
        self.assertIn('1/3',g.observe(r,100,10,(1,20),True,1))
        self.assertIn('2/3',g.observe(r,101,10,(1,20),True,60))
        self.assertIn('рекомендация:',g.observe(r,102,10,(1,20),True,120))
        for i in (3,4,5):
            v=g.observe(r,102+i,10,(1,20),True,i*60)
        self.assertIn('пауза',v)
    def test_healthy_resets(self):
        g=Guard()
        for i in (1,2): g.observe(r,i,10,(1,20),True,i)
        g.observe(r,3,5,(1,20),False,3)
        self.assertIn('1/3',g.observe(r,4,5,(1,20),True,4))
    def test_switch_resets(self):
        g=Guard()
        for i in (1,2): g.observe(r,i,10,(1,20),True,i)
        self.assertIn('1/3',g.observe(r1,3,10,(11,20),True,3))
if __name__=="__main__": unittest.main()
