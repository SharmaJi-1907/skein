using System;
using Trip.A;
using Trip.B;

namespace Trip
{
    public interface IShape
    {
        double Area();
    }

    public class Sq : IShape
    {
        public double Area() => 1;
    }

    public class Host
    {
        static IShape Make() => new Sq();

        void Over(int x) { }

        void Over(string x) { }

        public void Go(IShape s, object o, Action cb, dynamic d)
        {
            s.Area();
            var v = Make();
            v.Area();
            Make().Area();
            o.GetType().GetMethod("Area").Invoke(o, null);
            cb();
            Helper.Help();
            Over(1);
            Over("x");
            d.Anything();
            Func<int> f = () => 1;
            f();
        }
    }
}
